import {
  effectiveLevel, FLAG_LABELS, objectOf, OBJECT_FLAGS, type AccessFile, type FieldLevel,
} from './access.ts';
import type { FieldInfo } from './fields.ts';
import { mutedFlags, mutedLevel, type GroupAccess } from './groups.ts';

export interface FieldHolder { file: AccessFile; level: FieldLevel; via?: string; offset?: number }
export interface ObjectHolder { file: AccessFile; access: string; offset?: number }

/** Field permission names that a field definition answers to. */
export function permissionNames(key: string): string[] {
  return key.startsWith('Activity.') ? [key.replace('Activity', 'Task'), key.replace('Activity', 'Event')] : [key];
}

export function whoCanAccessField(key: string, files: Iterable<AccessFile>, fields: ReadonlyMap<string, FieldInfo>): FieldHolder[] {
  const names = new Set(permissionNames(key));
  const objects = new Set([...names].map(objectOf));
  return [...files].map((file): FieldHolder => {
    const entry = file.fields.filter((f) => names.has(f.name))
      .sort((a, b) => rank(effectiveLevel(b, fields)) - rank(effectiveLevel(a, fields)))[0];
    const level = effectiveLevel(entry, fields);
    if (level === 'none') {
      const all = file.objects.find((o) => objects.has(o.name) && o.flags.has('viewAllFields'));
      if (all) return { file, level: 'read', via: 'View All Fields', offset: all.element.start };
    }
    return { file, level, offset: entry?.element.start };
  }).sort((a, b) => rank(b.level) - rank(a.level) || a.file.name.localeCompare(b.file.name));
}

export function whoCanAccessObject(object: string, files: Iterable<AccessFile>): ObjectHolder[] {
  return [...files].map((file): ObjectHolder => {
    const entry = file.objects.find((o) => o.name === object);
    const access = OBJECT_FLAGS.filter((f) => entry?.flags.has(f)).map((f) => FLAG_LABELS[f]).join(', ');
    return { file, access, offset: entry?.element.start };
  }).sort((a, b) => Number(!!b.access) - Number(!!a.access) || a.file.name.localeCompare(b.file.name));
}

export interface GroupHolder { result: GroupAccess; access: string; muted: string; from: string[] }

const LEVEL_LABELS: Record<FieldLevel, string> = { none: '', read: 'Read', edit: 'Edit' };

/** Groups that give access to a field or object, or would if they didn't mute it. */
export function whichGroups(
  target: { field?: string; object?: string }, groups: GroupAccess[], fields: ReadonlyMap<string, FieldInfo>,
): GroupHolder[] {
  return groups.flatMap((result): GroupHolder[] => {
    let access: string;
    let muted: string;
    let from: string[];
    if (target.field) {
      const holder = whoCanAccessField(target.field, [result.file], fields)[0]!;
      const lost = permissionNames(target.field).map((n) => mutedLevel(result, n, fields)).find(Boolean);
      access = LEVEL_LABELS[holder.level];
      muted = lost ? LEVEL_LABELS[lost] : '';
      from = whoCanAccessField(target.field, result.sets, fields).filter((h) => h.level !== 'none').map((h) => h.file.name);
    } else {
      access = whoCanAccessObject(target.object!, [result.file])[0]!.access;
      muted = mutedFlags(result, target.object!).map((f) => FLAG_LABELS[f]).join(', ');
      from = whoCanAccessObject(target.object!, result.sets).filter((h) => h.access).map((h) => h.file.name);
    }
    return access || muted ? [{ result, access, muted, from }] : [];
  }).sort((a, b) => Number(!!b.access) - Number(!!a.access) || a.result.group.name.localeCompare(b.result.group.name));
}

export const rank = (level: FieldLevel) => ({ none: 0, read: 1, edit: 2 })[level];
