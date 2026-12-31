import {
  definitionKey, FLAG_LABELS, objectOf, REQUIRES, type AccessFile, type FieldEntry, type ObjectEntry, type ObjectFlag,
} from './access.ts';
import type { FieldInfo } from './fields.ts';
import { groupAccess, parseHolder, sameName, type GroupFile, type Model } from './groups.ts';
import { child, XmlError, type XmlElement } from './xml.ts';

export type CheckId =
  | 'invalid-xml' | 'required-field' | 'unknown-field' | 'edit-without-read' | 'read-only-field'
  | 'object-dependency' | 'duplicate-entry' | 'field-without-object'
  | 'unknown-permission-set' | 'multiple-muting' | 'mute-without-effect';
export type Severity = 'error' | 'warning' | 'info';

export interface TextEdit { start: number; end: number; text: string }
export interface Fix { title: string; edits: TextEdit[]; /** Changes nobody's access. */ safe: boolean }
export interface Finding { check: CheckId; severity: Severity; message: string; start: number; end: number; fixes: Fix[] }

export function check(
  source: string, path: string, fields: ReadonlyMap<string, FieldInfo>, disabled: ReadonlySet<string> = new Set(),
  model: Model = { access: [], groups: [] },
): Finding[] {
  let file;
  try {
    file = parseHolder(source, path);
  } catch (e) {
    if (!(e instanceof XmlError)) throw e;
    return [{ check: 'invalid-xml', severity: 'error', message: `This file is not valid XML. ${e.message}`, start: 0, end: 0, fixes: [] }];
  }

  const findings: Finding[] = [];
  const add = (check: CheckId, severity: Severity, element: XmlElement, message: string, fixes: Fix[]) =>
{
    // Underline just the name, so several problems in a row stay readable.
    const name = child(element, 'field') ?? child(element, 'object') ?? element;
    findings.push({ check, severity, message, start: name.start, end: name.end, fixes });
  };
  const remove = (title: string, element: XmlElement, safe = false): Fix =>
    ({ title, safe, edits: [removeElement(source, element)] });

  const finish = () => findings.filter((f) => !disabled.has(f.check)).sort((a, b) => a.start - b.start);

  if ('members' in file) {
    checkGroup(file, model, add, remove);
    return finish();
  }
  const muting = file.kind === 'mutingpermissionset';
  const objectsInProject = new Set([...fields.keys()].map(objectOf));

  for (const field of file.fields) {
    const info = fields.get(definitionKey(field.name));
    if (info?.required || isCustomObjectName(field.name)) {
      add('required-field', 'error', field.element,
        `${field.name} is always required, so Salesforce rejects field permissions for it. Object access already covers it.`,
        [remove('Remove this field permission', field.element, true)]);
      continue;
    }
    if (!info && isLocalCustomField(field.name) && objectsInProject.has(objectOf(definitionKey(field.name)))) {
      add('unknown-field', 'warning', field.element,
        `${field.name} is not in this project. The deployment fails if the field is not in the target org either.`,
        [remove('Remove this field permission', field.element)]);
    }
    // In a muting permission set, true means taken away, so the access rules below don't apply.
    if (muting) continue;
    if (field.editable && info?.readOnlyBecause) {
      add('read-only-field', 'warning', field.element,
        `${field.name} can't be edited because ${info.readOnlyBecause}, so editable should be false.`,
        [{ title: 'Set editable to false', safe: true, edits: [setChild(source, field.element, 'editable', 'false')] }]);
    } else if (field.editable && !field.readable) {
      add('edit-without-read', 'error', field.element,
        `${field.name} is editable but not readable. Edit access needs read access.`, [
          { title: 'Set readable to true', safe: false, edits: [setChild(source, field.element, 'readable', 'true')] },
          { title: 'Set editable to false', safe: false, edits: [setChild(source, field.element, 'editable', 'false')] },
        ]);
    }
  }

  for (const object of muting ? [] : file.objects) {
    const missing = new Set<ObjectFlag>();
    const dependents: ObjectFlag[] = [];
    for (const flag of object.flags) {
      const absent = (REQUIRES[flag] ?? []).filter((f) => !object.flags.has(f));
      if (absent.length) dependents.push(flag);
      absent.forEach((f) => missing.add(f));
    }
    if (!missing.size) continue;
    const list = (flags: Iterable<ObjectFlag>) => [...flags].map((f) => FLAG_LABELS[f]).join(', ');
    add('object-dependency', 'error', object.element,
      `${object.name}: ${list(dependents)} also needs ${list(missing)}.`, [
        { title: `Turn on ${list(missing)}`, safe: false, edits: setFlags(source, object.element, missing, 'true') },
        { title: `Turn off ${list(dependents)}`, safe: false, edits: setFlags(source, object.element, dependents, 'false') },
      ]);
  }

  const duplicates = <T extends FieldEntry | ObjectEntry>(entries: T[], signature: (entry: T) => string) => {
    const seen = new Map<string, T>();
    for (const entry of entries) {
      const first = seen.get(entry.name);
      if (!first) { seen.set(entry.name, entry); continue; }
      const same = signature(first) === signature(entry);
      add('duplicate-entry', 'error', entry.element,
        `${entry.name} is listed more than once${same ? '' : ' with different access'}.`,
        [remove(same ? 'Remove this duplicate' : 'Remove this entry and keep the first', entry.element, same)]);
    }
  };
  duplicates(file.fields, (f) => `${f.readable}/${f.editable}`);
  duplicates(file.objects, (o) => [...o.flags].join());

  if (muting) {
    checkMutes(file, model, add, remove);
    return finish();
  }

  const readableObjects = new Set(file.objects.filter((o) => o.flags.has('allowRead')).map((o) => o.name));
  const reported = new Set<string>();
  for (const field of file.fields) {
    const object = objectOf(field.name);
    if (!(field.readable || field.editable) || readableObjects.has(object) || reported.has(object)) continue;
    reported.add(object);
    add('field-without-object', 'info', field.element,
      `This file gives access to ${object} fields but not Read on ${object}. Users need that from another profile or permission set.`, []);
  }

  return finish();
}

type Add = (check: CheckId, severity: Severity, element: XmlElement, message: string, fixes: Fix[]) => void;
type Remove = (title: string, element: XmlElement, safe?: boolean) => Fix;

function checkGroup(group: GroupFile, model: Model, add: Add, remove: Remove) {
  const exists = (name: string, kind: AccessFile['kind']) => model.access.some((f) => f.kind === kind && sameName(f.name, name));
  for (const [members, kind, label] of [
    [group.members, 'permissionset', 'permission set'], [group.muting, 'mutingpermissionset', 'muting permission set'],
  ] as const) {
    members.forEach((member, i) => {
      if (members.findIndex((m) => sameName(m.name, member.name)) < i) {
        add('duplicate-entry', 'error', member.element, `${member.name} is listed more than once.`, [remove('Remove this duplicate', member.element, true)]);
      } else if (!member.name.includes('__') && !exists(member.name, kind)) {
        add('unknown-permission-set', 'warning', member.element,
          `The ${label} ${member.name} is not in this project. The deployment fails if it is not in the target org either.`,
          [remove('Remove it from this group', member.element)]);
      }
    });
  }
  const mutes = new Set(group.muting.map((m) => m.name.toLowerCase()));
  if (mutes.size > 1) {
    add('multiple-muting', 'error', group.muting.at(-1)!.element, 'A permission set group can have only one muting permission set.', []);
  }
}

/** Mutes that match nothing in any group that uses this file. */
function checkMutes(file: AccessFile, model: Model, add: Add, remove: Remove) {
  const groups = model.groups.filter((g) => g.muting.some((m) => sameName(m.name, file.name))).map((g) => groupAccess(g, model.access));
  // Access from a member outside the project is unknown, so there is nothing safe to say.
  if (!groups.length || groups.some((g) => g.missing.length)) return;
  const sets = groups.flatMap((g) => g.sets);
  const report = (name: string, element: XmlElement) => add('mute-without-effect', 'info', element,
    `Nothing to mute: no permission set in ${groups.map((g) => g.group.name).join(', ')} gives this access to ${name}.`,
    [remove('Remove this entry', element)]);

  for (const f of file.fields) {
    if (!f.readable && !f.editable) continue;
    if (!sets.some((s) => s.fields.some((x) => x.name === f.name && ((f.readable && (x.readable || x.editable)) || (f.editable && x.editable))))) report(f.name, f.element);
  }
  for (const o of file.objects) {
    if (o.flags.size && !sets.some((s) => s.objects.some((x) => x.name === o.name && [...o.flags].some((flag) => x.flags.has(flag))))) report(o.name, o.element);
  }
  for (const n of file.named) {
    if (n.flags.get('enabled') === 'true' && !sets.some((s) => s.named.some((x) => x.section === n.section && x.name === n.name && x.flags.get('enabled') === 'true'))) report(n.name, n.element);
  }
}

/** Name is always required on custom objects. */
const isCustomObjectName = (field: string) => /__c\.Name$/.test(field);

/** A custom field without a managed-package prefix, which should therefore be in source. */
const isLocalCustomField = (field: string) => /\.(?!\w+?__\w+__c$)\w+__c$/.test(field);

/** Edits that change nobody's access, with repeats and overlaps dropped. */
export function safeEdits(findings: Finding[]): TextEdit[] {
  const edits = findings.flatMap((f) => f.fixes.filter((x) => x.safe).flatMap((x) => x.edits))
    .sort((a, b) => a.start - b.start || b.end - a.end);
  const kept: TextEdit[] = [];
  for (const edit of edits) if (!kept.length || edit.start >= kept.at(-1)!.end) kept.push(edit);
  return kept;
}

export function applyEdits(source: string, edits: TextEdit[]): string {
  return [...edits].sort((a, b) => b.start - a.start)
    .reduce((text, e) => text.slice(0, e.start) + e.text + text.slice(e.end), source);
}

function removeElement(source: string, element: XmlElement): TextEdit {
  const lineStart = source.lastIndexOf('\n', element.start - 1) + 1;
  const trailing = /^[ \t]*(\r?\n|$)/.exec(source.slice(element.end));
  const alone = !source.slice(lineStart, element.start).trim() && trailing;
  return alone
    ? { start: lineStart, end: element.end + trailing[0].length, text: '' }
    : { start: element.start, end: element.end, text: '' };
}

function setChild(source: string, parent: XmlElement, name: string, value: string): TextEdit {
  const existing = child(parent, name);
  const markup = `<${name}>${value}</${name}>`;
  if (existing) return { start: existing.start, end: existing.end, text: markup };
  // Salesforce writes these elements alphabetically, so insert the new one in order.
  const next = parent.children.find((c) => c.name > name);
  const neighbour = next ?? parent.children.at(-1)!;
  const gap = /\r?\n[ \t]*$/.exec(source.slice(0, neighbour.start))?.[0] ?? '';
  return next
    ? { start: next.start, end: next.start, text: markup + gap }
    : { start: neighbour.end, end: neighbour.end, text: gap + markup };
}

function setFlags(source: string, parent: XmlElement, flags: Iterable<ObjectFlag>, value: string): TextEdit[] {
  const merged = new Map<string, TextEdit>();
  for (const flag of [...flags].sort()) {
    const edit = setChild(source, parent, flag, value);
    const key = `${edit.start}:${edit.end}`;
    const earlier = merged.get(key);
    // Several insertions can land on the same spot; join them so their order is fixed.
    if (earlier) earlier.text += edit.text; else merged.set(key, edit);
  }
  return [...merged.values()];
}
