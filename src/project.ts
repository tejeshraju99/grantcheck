import * as vscode from 'vscode';
import { definitionKey, holderFromPath, objectOf, type AccessFile } from './core/access.ts';
import { groupAccess, parseHolder, toModel, type GroupAccess, type GroupFile, type Model } from './core/groups.ts';
import { fieldKeyFromPath, parseField, type FieldInfo } from './core/fields.ts';

export const ACCESS_GLOB = '**/*.{profile,permissionset,mutingpermissionset,permissionsetgroup}-meta.xml';
const FIELD_GLOB = '**/objects/*/fields/*.field-meta.xml';
const EXCLUDE = '**/{node_modules,.sfdx,.sf,.git}/**';
const EXCLUDED_PATH = /\/(node_modules|\.sfdx|\.sf|\.git)\//;

export async function readText(uri: vscode.Uri): Promise<string> {
  return new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
}

/** What one workspace folder says about fields and access, kept current from file changes. */
export class Project implements vscode.Disposable {
  readonly fields = new Map<string, FieldInfo>();
  readonly access = new Map<string, { uri: vscode.Uri; file: AccessFile | GroupFile }>();
  readonly ready: Promise<void>;
  private cachedGroups: GroupAccess[] | undefined;
  /** The same field can be defined in more than one package folder: field key, then file. */
  private readonly definitions = new Map<string, Map<string, FieldInfo>>();
  private readonly changed = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.changed.event;
  private readonly disposables: vscode.Disposable[] = [this.changed];

  constructor(readonly folder: vscode.WorkspaceFolder, private readonly log: vscode.LogOutputChannel) {
    for (const glob of [ACCESS_GLOB, FIELD_GLOB]) {
      const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, glob));
      const update = async (uri: vscode.Uri) => {
        if (EXCLUDED_PATH.test(uri.path)) return;
        await this.ready;
        await this.load(uri);
        this.changed.fire(uri);
      };
      watcher.onDidChange(update);
      watcher.onDidCreate(update);
      watcher.onDidDelete(update);
      this.disposables.push(watcher);
    }
    this.ready = this.loadAll();
  }

  get model(): Model { return toModel([...this.access.values()].map((a) => a.file)); }

  /** Profiles and permission sets, which give access on their own. */
  get files(): AccessFile[] { return this.model.access.filter((f) => f.kind !== 'mutingpermissionset'); }

  get groups(): GroupAccess[] {
    if (!this.cachedGroups) {
      const { access, groups } = this.model;
      this.cachedGroups = groups.map((g) => groupAccess(g, access));
    }
    return this.cachedGroups;
  }

  find(glob = ACCESS_GLOB) {
    return vscode.workspace.findFiles(new vscode.RelativePattern(this.folder, glob), EXCLUDE);
  }

  uriOf(file: AccessFile | GroupFile): vscode.Uri | undefined {
    return [...this.access.values()].find((a) => a.file === file)?.uri;
  }

  /** Every field that is defined here or named in a permission, for the picker. */
  knownFields(): string[] {
    const keys = new Set(this.fields.keys());
    for (const file of this.files) for (const f of file.fields) keys.add(definitionKey(f.name));
    return [...keys].sort();
  }

  knownObjects(): string[] {
    const names = new Set(this.knownFields().map(objectOf));
    for (const file of this.files) for (const o of file.objects) names.add(o.name);
    return [...names].sort();
  }

  private async loadAll() {
    const uris = (await Promise.all([this.find(), this.find(FIELD_GLOB)])).flat();
    // Large projects have thousands of field files, so read them in batches.
    for (let i = 0; i < uris.length; i += 100) {
      await Promise.all(uris.slice(i, i + 100).map((uri) => this.load(uri)));
    }
  }

  private async load(uri: vscode.Uri) {
    const id = uri.toString();
    const key = fieldKeyFromPath(uri.path);
    let text: string | undefined;
    try { text = await readText(uri); } catch { /* deleted */ }
    try {
      if (key) {
        const found = this.definitions.get(key) ?? new Map<string, FieldInfo>();
        this.definitions.set(key, found);
        found.delete(id);
        if (text !== undefined) found.set(id, parseField(text, uri.path));
      } else if (holderFromPath(uri.path)) {
        this.cachedGroups = undefined;
        this.access.delete(id);
        if (text !== undefined) this.access.set(id, { uri, file: parseHolder(text, uri.path) });
      }
    } catch (e) {
      this.log.warn(`Skipped ${uri.fsPath}: ${e instanceof Error ? e.message : e}`);
    }
    if (key) {
      const infos = [...this.definitions.get(key)!.values()];
      if (infos.length) this.fields.set(key, infos.find((i) => i.required) ?? infos[0]!);
      else this.fields.delete(key);
    }
  }

  dispose() { this.disposables.forEach((d) => d.dispose()); }
}
