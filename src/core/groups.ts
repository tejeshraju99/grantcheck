import {
  effectiveLevel, holderFromPath, OBJECT_FLAGS, parseAccess, REQUIRES,
  type AccessFile, type FieldEntry, type FieldLevel, type NamedEntry, type ObjectEntry, type ObjectFlag,
} from './access.ts';
import type { FieldInfo } from './fields.ts';
import { childText, parseXml, type XmlElement } from './xml.ts';

export interface Member { name: string; element: XmlElement }

export interface GroupFile {
  kind: 'permissionsetgroup';
  name: string;
  members: Member[];
  muting: Member[];
}

/** Everything a set of files says about access. */
export interface Model { access: AccessFile[]; groups: GroupFile[] }

export interface GroupAccess {
  group: GroupFile;
  /** What someone gets from the group, after muting. */
  file: AccessFile;
  sets: AccessFile[];
  mutes: AccessFile[];
  /** Members that are not in the project, so their access is unknown. */
  missing: string[];
}

export function parseHolder(source: string, path: string): AccessFile | GroupFile {
  const holder = holderFromPath(path);
  if (holder?.kind !== 'permissionsetgroup') return parseAccess(source, path);
  const root = parseXml(source);
  const list = (tag: string) => root.children
    .filter((c) => c.name === tag && c.text.trim()).map((element) => ({ name: element.text.trim(), element }));
  return { kind: 'permissionsetgroup', name: holder.name, members: list('permissionSets'), muting: list('mutingPermissionSets') };
}

export function toModel(files: Iterable<AccessFile | GroupFile>): Model {
  const model: Model = { access: [], groups: [] };
  for (const file of files) if ('members' in file) model.groups.push(file); else model.access.push(file);
  return model;
}

export const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Permissions add up across the sets in a group, then the muting permission set takes some away. */
export function groupAccess(group: GroupFile, access: AccessFile[]): GroupAccess {
  const missing: string[] = [];
  const resolve = (members: Member[], kind: AccessFile['kind']) => {
    const files = new Set<AccessFile>();
    for (const m of members) {
      const found = access.find((f) => f.kind === kind && sameName(f.name, m.name));
      if (found) files.add(found); else missing.push(m.name);
    }
    return [...files];
  };
  const sets = resolve(group.members, 'permissionset');
  const mutes = resolve(group.muting, 'mutingpermissionset');

  const fields = new Map<string, FieldEntry>();
  for (const f of sets.flatMap((s) => s.fields)) {
    const had = fields.get(f.name);
    fields.set(f.name, { ...f, readable: f.readable || !!had?.readable, editable: f.editable || !!had?.editable });
  }
  const objects = new Map<string, ObjectEntry>();
  for (const o of sets.flatMap((s) => s.objects)) {
    objects.set(o.name, { ...o, flags: new Set([...(objects.get(o.name)?.flags ?? []), ...o.flags]) });
  }
  const named = new Map<string, NamedEntry>();
  for (const n of sets.flatMap((s) => s.named)) {
    const key = `${n.section}:${n.name}`;
    const flags = new Map(named.get(key)?.flags);
    for (const [flag, value] of n.flags) if (strength(value) >= strength(flags.get(flag))) flags.set(flag, value);
    named.set(key, { ...n, flags });
  }

  for (const mute of mutes) {
    for (const m of mute.fields) {
      const f = fields.get(m.name);
      // Nobody can edit a field they can't read, so muting Read mutes Edit too.
      if (f) fields.set(m.name, { ...f, readable: f.readable && !m.readable, editable: f.editable && !m.editable && !m.readable });
    }
    for (const m of mute.objects) {
      const o = objects.get(m.name);
      if (o) objects.set(m.name, { ...o, flags: withoutMuted(o.flags, m.flags) });
    }
    for (const m of mute.named) {
      const n = named.get(`${m.section}:${m.name}`);
      if (n) named.set(`${m.section}:${m.name}`, { ...n, flags: new Map([...n.flags].map(([k, v]) => [k, strength(m.flags.get(k)) > 0 ? (v === 'true' ? 'false' : 'None') : v])) });
    }
  }

  return {
    group, sets, mutes, missing,
    file: { kind: 'permissionsetgroup', name: group.name, fields: [...fields.values()], objects: [...objects.values()], named: [...named.values()], other: new Map() },
  };
}

/** Muting a permission also mutes the ones that depend on it. */
function withoutMuted(flags: Set<ObjectFlag>, muted: Set<ObjectFlag>): Set<ObjectFlag> {
  return new Set([...flags].filter((f) => !muted.has(f) && !(REQUIRES[f] ?? []).some((r) => muted.has(r))));
}

const strength = (value: string | undefined) =>
  value === undefined ? -1 : ['false', 'None', 'Hidden'].includes(value) ? 0 : value === 'Available' ? 1 : 2;

/** A plain description of what the group's muting permission set removed from one field, if anything. */
export function mutedLevel(result: GroupAccess, field: string, fields: ReadonlyMap<string, FieldInfo>): FieldLevel | undefined {
  const levels = result.sets.flatMap((s) => s.fields).filter((f) => f.name === field).map((f) => effectiveLevel(f, fields));
  const before: FieldLevel = levels.includes('edit') ? 'edit' : levels.includes('read') ? 'read' : 'none';
  const after = effectiveLevel(result.file.fields.find((f) => f.name === field), fields);
  return before === after ? undefined : before;
}

/** Object permissions the group's sets give that its muting permission set takes away. */
export function mutedFlags(result: GroupAccess, object: string): ObjectFlag[] {
  const given = new Set(result.sets.flatMap((s) => s.objects).filter((o) => o.name === object).flatMap((o) => [...o.flags]));
  const left = result.file.objects.find((o) => o.name === object)?.flags;
  return OBJECT_FLAGS.filter((f) => given.has(f) && !left?.has(f));
}
