import * as vscode from 'vscode';
import { holderFromPath, type AccessFile } from './core/access.ts';
import { check, safeEdits, type Finding, type Severity, type TextEdit } from './core/checks.ts';
import { fieldKeyFromPath, objectFromPath } from './core/fields.ts';
import { parseHolder, toModel, type GroupFile } from './core/groups.ts';
import { compareAccess, compareGroups, renderReview, type HolderReview } from './core/review.ts';
import { whichGroups, whoCanAccessField, whoCanAccessObject } from './core/who.ts';
import { changedAccessFiles, detectBase, fileAt, resolveCommit } from './git.ts';
import { ACCESS_GLOB, Project, readText } from './project.ts';

const SELECTOR: vscode.DocumentSelector = [
  { scheme: 'file', pattern: ACCESS_GLOB },
];
const DEFINITIONS: vscode.DocumentSelector = [
  { scheme: 'file', pattern: '**/objects/*/fields/*.field-meta.xml' },
  { scheme: 'file', pattern: '**/objects/*/*.object-meta.xml' },
];
const SEVERITY: Record<Severity, vscode.DiagnosticSeverity> = {
  error: vscode.DiagnosticSeverity.Error, warning: vscode.DiagnosticSeverity.Warning, info: vscode.DiagnosticSeverity.Information,
};
const REVIEW_SCHEME = 'grantcheck-review';

export function activate(context: vscode.ExtensionContext) {
  const log = vscode.window.createOutputChannel('GrantCheck', { log: true });
  const app = new App(log);
  context.subscriptions.push(log, app);
}

class App implements vscode.Disposable {
  private readonly projects = new Map<string, Project>();
  private readonly diagnostics = vscode.languages.createDiagnosticCollection('grantcheck');
  /** Files that stay in the Problems panel after their editor closes. */
  private readonly checkedAll = new Set<string>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly lenses = new vscode.EventEmitter<void>();
  private readonly reviewChanged = new vscode.EventEmitter<vscode.Uri>();
  private readonly reviews = new Map<string, string>();
  private readonly disposables: vscode.Disposable[];

  constructor(private readonly log: vscode.LogOutputChannel) {
    const command = (name: string, run: (...args: any[]) => Promise<void>) =>
      vscode.commands.registerCommand(`grantcheck.${name}`, async (...args) => {
        try { await run(...args); } catch (e) {
          this.log.error(e instanceof Error ? e : String(e));
          const choice = await vscode.window.showErrorMessage(`GrantCheck couldn't finish. ${e instanceof Error ? e.message.split('\n')[0] : e}`, 'Show Log');
          if (choice) this.log.show();
        }
      });

    this.disposables = [
      this.diagnostics, this.lenses, this.reviewChanged,
      command('checkAll', () => this.checkAll()),
      command('fixSafe', () => this.fixSafe()),
      command('whoHasAccess', (target?: Target) => this.whoHasAccess(target)),
      command('reviewChanges', () => this.reviewChanges()),
      vscode.languages.registerCodeActionsProvider(SELECTOR, { provideCodeActions: (d, r) => this.codeActions(d, r) },
        { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }),
      vscode.languages.registerCodeLensProvider(DEFINITIONS, {
        onDidChangeCodeLenses: this.lenses.event, provideCodeLenses: (d) => this.codeLenses(d),
      }),
      vscode.workspace.registerTextDocumentContentProvider(REVIEW_SCHEME, {
        onDidChange: this.reviewChanged.event,
        provideTextDocumentContent: (uri) => this.reviews.get(uri.toString()) ?? 'Run the access review again to see it here.',
      }),
      vscode.workspace.onDidOpenTextDocument((d) => this.schedule(d, 0)),
      vscode.workspace.onDidChangeTextDocument((e) => this.schedule(e.document, 300)),
      vscode.workspace.onDidCloseTextDocument((d) => {
        clearTimeout(this.timers.get(d.uri.toString()));
        if (!this.checkedAll.has(d.uri.toString())) this.diagnostics.delete(d.uri);
        else void this.checkFile(d.uri);
      }),
      vscode.workspace.onDidChangeWorkspaceFolders((e) => {
        for (const f of e.removed) { this.projects.get(f.uri.toString())?.dispose(); this.projects.delete(f.uri.toString()); }
        e.added.forEach((f) => this.addProject(f));
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (!e.affectsConfiguration('grantcheck')) return;
        this.recheck();
        this.lenses.fire();
      }),
    ];
    vscode.workspace.workspaceFolders?.forEach((f) => this.addProject(f));
  }

  private addProject(folder: vscode.WorkspaceFolder) {
    const project = new Project(folder, this.log);
    this.projects.set(folder.uri.toString(), project);
    let timer: NodeJS.Timeout | undefined;
    project.onDidChange((uri) => {
      // A branch switch changes many files at once, so refresh once things settle.
      clearTimeout(timer);
      timer = setTimeout(() => { this.recheck(); this.lenses.fire(); }, 300);
      if (this.checkedAll.has(uri.toString())) void this.checkFile(uri);
    });
    void project.ready.then(() => { this.recheck(); this.lenses.fire(); });
  }

  private projectOf(uri: vscode.Uri): Project | undefined {
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    return folder && this.projects.get(folder.uri.toString());
  }

  // Checks

  private async findings(source: string, uri: vscode.Uri): Promise<Finding[]> {
    const project = this.projectOf(uri);
    if (!project) return [];
    await project.ready;
    const disabled = vscode.workspace.getConfiguration('grantcheck', uri).get<string[]>('disabledChecks', []);
    return check(source, uri.path, project.fields, new Set(disabled), project.model);
  }

  private schedule(document: vscode.TextDocument, delay: number) {
    if (document.uri.scheme !== 'file' || !holderFromPath(document.uri.path)) return;
    const id = document.uri.toString();
    clearTimeout(this.timers.get(id));
    this.timers.set(id, setTimeout(() => { this.timers.delete(id); void this.checkDocument(document); }, delay));
  }

  private async checkDocument(document: vscode.TextDocument) {
    const version = document.version;
    const findings = await this.findings(document.getText(), document.uri);
    if (document.isClosed || document.version !== version) return;
    this.publish(document.uri, findings, (offset) => document.positionAt(offset));
  }

  private async checkFile(uri: vscode.Uri): Promise<number> {
    const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
    let source: string;
    try { source = open?.getText() ?? await readText(uri); } catch {
      this.diagnostics.delete(uri);
      this.checkedAll.delete(uri.toString());
      return 0;
    }
    const findings = await this.findings(source, uri);
    this.publish(uri, findings, positions(source));
    return findings.length;
  }

  private publish(uri: vscode.Uri, findings: Finding[], at: (offset: number) => vscode.Position) {
    this.diagnostics.set(uri, findings.map((f) => {
      const d = new vscode.Diagnostic(new vscode.Range(at(f.start), at(f.end)), f.message, SEVERITY[f.severity]);
      d.source = 'GrantCheck';
      d.code = f.check;
      return d;
    }));
  }

  private recheck() {
    vscode.workspace.textDocuments.forEach((d) => this.schedule(d, 0));
    for (const id of this.checkedAll) void this.checkFile(vscode.Uri.parse(id));
  }

  private async checkAll() {
    let total = 0;
    let files = 0;
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'GrantCheck: checking permission files' }, async () => {
      for (const project of this.projects.values()) {
        for (const uri of await project.find()) {
          this.checkedAll.add(uri.toString());
          total += await this.checkFile(uri);
          files++;
        }
      }
    });
    if (!files) return void vscode.window.showInformationMessage('GrantCheck found no profile, permission set or permission set group files in this workspace.');
    if (total) await vscode.commands.executeCommand('workbench.actions.view.problems');
    void vscode.window.showInformationMessage(`GrantCheck checked ${plural(files, 'file')} and found ${total ? plural(total, 'item') : 'no problems'}.`);
  }

  private async codeActions(document: vscode.TextDocument, range: vscode.Range): Promise<vscode.CodeAction[]> {
    const findings = await this.findings(document.getText(), document.uri);
    const actions: vscode.CodeAction[] = [];
    for (const finding of findings) {
      const where = new vscode.Range(document.positionAt(finding.start), document.positionAt(finding.end));
      if (!where.intersection(range)) continue;
      for (const fix of finding.fixes) {
        const action = new vscode.CodeAction(fix.title, vscode.CodeActionKind.QuickFix);
        action.edit = toWorkspaceEdit(document, fix.edits);
        action.isPreferred = fix.safe;
        action.diagnostics = this.diagnostics.get(document.uri)?.filter((d) => d.code === finding.check && d.range.isEqual(where));
        actions.push(action);
      }
    }
    return actions;
  }

  private async fixSafe() {
    const document = vscode.window.activeTextEditor?.document;
    if (!document || !holderFromPath(document.uri.path)) {
      return void vscode.window.showInformationMessage('Open a profile, permission set or permission set group file first.');
    }
    const edits = safeEdits(await this.findings(document.getText(), document.uri));
    if (!edits.length) return void vscode.window.showInformationMessage('Nothing here can be fixed without changing access. Use the quick fixes on each problem to choose.');
    await vscode.workspace.applyEdit(toWorkspaceEdit(document, edits));
    void vscode.window.showInformationMessage(`GrantCheck made ${plural(edits.length, 'fix', 'fixes')}. Review and save the file to keep them.`);
  }

  // Who has access

  private async codeLenses(document: vscode.TextDocument): Promise<vscode.CodeLens[]> {
    if (!vscode.workspace.getConfiguration('grantcheck').get('showAccessSummary', true)) return [];
    const project = this.projectOf(document.uri);
    const field = fieldKeyFromPath(document.uri.path);
    const object = objectFromPath(document.uri.path);
    if (!project || !(field || object)) return [];
    await project.ready;
    if (!project.files.length) return [];

    let title: string;
    if (field) {
      if (project.fields.get(field)?.required) {
        title = 'Always required: anyone with access to the object can use this field';
      } else {
        const holders = whoCanAccessField(field, project.files, project.fields);
        const edit = holders.filter((h) => h.level === 'edit').length;
        const read = holders.filter((h) => h.level === 'read').length;
        title = edit + read ? `${edit} can edit, ${read} can only read` : 'No profile or permission set here gives access';
      }
    } else {
      const count = whoCanAccessObject(object!, project.files).filter((h) => h.access).length;
      title = count ? `${plural(count, 'profile or permission set', 'profiles and permission sets')} with access` : 'No profile or permission set here gives access';
    }
    const groups = whichGroups({ field, object }, project.groups, project.fields).filter((g) => g.access).length;
    if (groups && !(field && project.fields.get(field)?.required)) title += `, included in ${plural(groups, 'permission set group')}`;
    const target: Target = { folder: project.folder.uri.toString(), field, object };
    return [new vscode.CodeLens(new vscode.Range(0, 0, 0, 0), { title, command: 'grantcheck.whoHasAccess', arguments: [target] })];
  }

  private async whoHasAccess(target?: Target) {
    const project = target ? this.projects.get(target.folder) : await this.pickProject();
    if (!project) return;
    await project.ready;
    if (!target) {
      const picked = await vscode.window.showQuickPick([
        ...project.knownObjects().map((o) => ({ label: o, description: 'object', field: undefined, object: o as string | undefined })),
        ...project.knownFields().map((f) => ({ label: f, description: 'field', field: f as string | undefined, object: undefined })),
      ], { title: 'Who has access to…', placeHolder: 'Type an object or field API name' });
      if (!picked) return;
      target = { folder: project.folder.uri.toString(), field: picked.field, object: picked.object };
    }

    type Item = vscode.QuickPickItem & { file?: AccessFile | GroupFile; offset?: number };
    const toItem = (file: AccessFile, description: string, offset?: number): Item => ({
      label: file.name, description: `${file.kind === 'profile' ? 'Profile' : 'Permission set'}${description && `, ${description}`}`, file, offset,
    });
    const items: Item[] = [];
    const group = (label: string, entries: Item[]) => {
      if (entries.length) items.push({ label, kind: vscode.QuickPickItemKind.Separator }, ...entries);
    };
    if (target.field) {
      const holders = whoCanAccessField(target.field, project.files, project.fields);
      const at = (level: string) => holders.filter((h) => h.level === level).map((h) => toItem(h.file, h.via ? `through ${h.via}` : '', h.offset));
      group('Can edit', at('edit'));
      group('Can only read', at('read'));
      group('No access in this file', at('none'));
    } else {
      const holders = whoCanAccessObject(target.object!, project.files);
      group('Has access', holders.filter((h) => h.access).map((h) => toItem(h.file, h.access, h.offset)));
      group('No access in this file', holders.filter((h) => !h.access).map((h) => toItem(h.file, '', h.offset)));
    }
    const inGroups = whichGroups(target, project.groups, project.fields).map(({ result, access, muted, from }): Item => ({
      label: result.group.name,
      description: [access || 'No access', muted && `mutes ${muted}`, `from ${from.join(', ')}`].filter(Boolean).join(', '),
      detail: result.missing.length ? `Not in this project, so not counted: ${result.missing.join(', ')}` : undefined,
      file: result.group,
    }));
    // Always-required fields need no permission, so a group can't add to them.
    if (!(target.field && project.fields.get(target.field)?.required)) group('Through a permission set group', inGroups);
    if (!items.length) return void vscode.window.showInformationMessage('GrantCheck found no profile or permission set files in this folder.');
    const choice = await vscode.window.showQuickPick(items, {
      title: `Who has access to ${target.field ?? target.object}`, placeHolder: 'Choose one to open its file', matchOnDescription: true,
    });
    const uri = choice?.file && project.uriOf(choice.file);
    if (!uri) return;
    const document = await vscode.workspace.openTextDocument(uri);
    const position = document.positionAt(choice.offset ?? 0);
    await vscode.window.showTextDocument(document, { selection: new vscode.Range(position, position) });
  }

  // Access review

  private async reviewChanges() {
    const project = await this.pickProject();
    if (!project) return;
    const cwd = project.folder.uri.fsPath;
    const configured = vscode.workspace.getConfiguration('grantcheck', project.folder).get<string>('baseBranch', '').trim();
    const ref = (await vscode.window.showInputBox({
      title: 'Review access changes', prompt: 'Compare your saved files with this branch, tag or commit',
      value: configured || await detectBase(cwd) || 'HEAD',
    }))?.trim();
    if (!ref) return;
    let commit: string;
    try { commit = await resolveCommit(cwd, ref); } catch (e) {
      this.log.warn(String(e));
      return void vscode.window.showErrorMessage(`Git couldn't find "${ref}" in this folder. Check the name, and that the folder is a Git repository with at least one commit.`);
    }

    await project.ready;
    const { root, prefix, base, files } = await changedAccessFiles(cwd, commit);
    // Groups depend on files that didn't change too, so compare the whole project before and after.
    const after = new Map<string, AccessFile | GroupFile>([...project.access].map(([id, a]) => [id, a.file]));
    const before = new Map(after);
    const reviews: HolderReview[] = [];
    const unreadable: string[] = [];
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'GrantCheck: comparing access' }, async () => {
      for (const file of files) {
        const oldPath = file.oldPath ?? file.path;
        const oldText = file.status === 'added' ? undefined : await fileAt(root, base, oldPath);
        const uri = vscode.Uri.joinPath(project.folder.uri, file.path.slice(prefix.length));
        const newText = file.status === 'deleted' ? undefined : await readText(uri);
        try {
          const old = oldText === undefined ? undefined : parseHolder(oldText.replace(/^\uFEFF/, ''), oldPath);
          const now = newText === undefined ? undefined : parseHolder(newText, file.path);
          const id = uri.toString();
          before.delete(id);
          after.delete(id);
          if (old) before.set(id, old);
          if (now) after.set(id, now);
          // Groups and muting permission sets are covered by the group comparison below.
          const own = (f: AccessFile | GroupFile | undefined) => f && !('members' in f) && f.kind !== 'mutingpermissionset' ? f : undefined;
          if (own(old) || own(now)) reviews.push(compareAccess(own(old), own(now), project.fields));
        } catch (e) {
          this.log.warn(`${file.path}: ${e}`);
          unreadable.push(file.path);
        }
      }
    });
    reviews.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));

    const uri = vscode.Uri.from({ scheme: REVIEW_SCHEME, path: `/${project.folder.name} access changes.md` });
    this.reviews.set(uri.toString(), renderReview(reviews, ref, unreadable,
      compareGroups(toModel(before.values()), toModel(after.values()), project.fields)));
    this.reviewChanged.fire(uri);
    await vscode.commands.executeCommand('markdown.showPreview', uri);
    const choice = await vscode.window.showInformationMessage('Access review is ready.', 'Copy as Markdown');
    if (choice) await vscode.env.clipboard.writeText(this.reviews.get(uri.toString())!);
  }

  private async pickProject(): Promise<Project | undefined> {
    if (!this.projects.size) return void vscode.window.showInformationMessage('Open your Salesforce DX project folder first.');
    if (this.projects.size === 1) return [...this.projects.values()][0];
    const folder = await vscode.window.showWorkspaceFolderPick({ placeHolder: 'Choose a project' });
    return folder && this.projects.get(folder.uri.toString());
  }

  dispose() {
    this.timers.forEach((t) => clearTimeout(t));
    this.projects.forEach((p) => p.dispose());
    this.disposables.forEach((d) => d.dispose());
  }
}

interface Target { folder: string; field?: string; object?: string }

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function toWorkspaceEdit(document: vscode.TextDocument, edits: TextEdit[]): vscode.WorkspaceEdit {
  const result = new vscode.WorkspaceEdit();
  for (const e of edits) {
    result.replace(document.uri, new vscode.Range(document.positionAt(e.start), document.positionAt(e.end)), e.text);
  }
  return result;
}

/** Offset to line and column for a file that is not open in an editor. */
function positions(source: string): (offset: number) => vscode.Position {
  const starts = [0];
  for (let i = source.indexOf('\n'); i >= 0; i = source.indexOf('\n', i + 1)) starts.push(i + 1);
  return (offset) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (starts[mid]! <= offset) low = mid; else high = mid - 1;
    }
    return new vscode.Position(low, offset - starts[low]!);
  };
}
