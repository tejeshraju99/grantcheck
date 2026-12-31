import {
  effectiveLevel, FLAG_LABELS, OBJECT_FLAGS, type AccessFile, type FieldLevel, type HolderKind, type ObjectFlag,
} from './access.ts';
import type { FieldInfo } from './fields.ts';
import { groupAccess, sameName, type GroupFile, type Member, type Model } from './groups.ts';
import { rank } from './who.ts';

export type Direction = 'gained' | 'lost' | 'changed';
export interface Change { direction: Direction; what: string; detail: string; highRisk: boolean; entryRemoved?: boolean }
export interface HolderReview { kind: HolderKind; name: string; status: 'added' | 'deleted' | 'changed'; changes: Change[]; notes?: string[] }

const RISKY_FLAGS = new Set<ObjectFlag>(['viewAllRecords', 'modifyAllRecords', 'viewAllFields']);
const RISKY_SYSTEM = new Set([
  'AssignPermissionSets', 'AuthorApex', 'CustomizeApplication', 'ManageInternalUsers', 'ManageProfilesPermissionsets',
  'ManageRoles', 'ManageSharing', 'ManageUsers', 'ModifyAllData', 'ModifyMetadata', 'ResetPasswords', 'ViewAllData',
]);

const LEVELS: Record<FieldLevel, string> = { none: 'no access', read: 'Read', edit: 'Edit' };

export function compareAccess(
  before: AccessFile | undefined, after: AccessFile | undefined, fields: ReadonlyMap<string, FieldInfo> = new Map(),
): HolderReview {
  const holder = (after ?? before)!;
  const changes: Change[] = [];

  eachKey(fieldLevels(before, fields), fieldLevels(after, fields), (name, old = 'none', now = 'none', removed) => {
    if (old === now) return;
    const gained = rank(now) > rank(old);
    changes.push({ direction: gained ? 'gained' : 'lost', what: `Field ${name}`, detail: `${LEVELS[old]} to ${LEVELS[now]}`, highRisk: false, entryRemoved: removed });
  });

  eachKey(objectFlags(before), objectFlags(after), (name, old = new Set(), now = new Set(), removed) => {
    const added = OBJECT_FLAGS.filter((f) => now.has(f) && !old.has(f));
    const dropped = OBJECT_FLAGS.filter((f) => old.has(f) && !now.has(f));
    const push = (direction: Direction, flags: ObjectFlag[], highRisk: boolean) => flags.length && changes.push({
      direction, highRisk, what: `Object ${name}`, detail: flags.map((f) => FLAG_LABELS[f]).join(', '),
      entryRemoved: direction === 'lost' && removed,
    });
    push('gained', added, added.some((f) => RISKY_FLAGS.has(f)));
    push('lost', dropped, false);
  });

  eachKey(namedValues(before), namedValues(after), (key, old, now, removed) => {
    const { label, name } = (now ?? old)!;
    const flags = new Set([...(old?.flags.keys() ?? []), ...(now?.flags.keys() ?? [])]);
    for (const flag of flags) {
      const was = old?.flags.get(flag) ?? OFF[flag] ?? 'false';
      const is = now?.flags.get(flag) ?? OFF[flag] ?? 'false';
      if (was === is || (isOff(was) && isOff(is))) continue;
      const direction: Direction = is === 'true' || isOff(was) ? 'gained' : was === 'true' || isOff(is) ? 'lost' : 'changed';
      changes.push({
        direction, what: `${label} ${name}`,
        detail: ACCESS_FLAGS.has(flag) ? (direction === 'gained' ? 'Turned on' : 'Turned off') : `${flag}: ${was} to ${is}`,
        highRisk: direction === 'gained' && key.startsWith('userPermissions:') && RISKY_SYSTEM.has(name),
        entryRemoved: direction === 'lost' && removed,
      });
    }
  });

  eachKey(before?.other ?? new Map<string, string[]>(), after?.other ?? new Map<string, string[]>(), (section, old = [], now = []) => {
    if ([...old].sort().join('\n') !== [...now].sort().join('\n')) {
      changes.push({ direction: 'changed', what: `Setting ${section}`, detail: 'Changed. Check it in the file.', highRisk: false });
    }
  });

  return { kind: holder.kind, name: holder.name, status: !before ? 'added' : !after ? 'deleted' : 'changed', changes };
}

/** What a change to a group, its muting permission set or any of its members means for people in the group. */
export function compareGroups(before: Model, after: Model, fields: ReadonlyMap<string, FieldInfo>): HolderReview[] {
  const names = new Set([...before.groups, ...after.groups].map((g) => g.name));
  return [...names].sort().flatMap((name): HolderReview[] => {
    const old = before.groups.find((g) => g.name === name);
    const now = after.groups.find((g) => g.name === name);
    const was = old && groupAccess(old, before.access);
    const is = now && groupAccess(now, after.access);
    const notes: string[] = [];
    if (old && now) {
      const moved = (list: (g: GroupFile) => Member[], label: string) => {
        const only = (a: GroupFile, b: GroupFile) => list(a).filter((m) => !list(b).some((x) => sameName(x.name, m.name))).map((m) => m.name).join(', ');
        if (only(now, old)) notes.push(`${label} added: ${only(now, old)}.`);
        if (only(old, now)) notes.push(`${label} removed: ${only(old, now)}.`);
      };
      moved((g) => g.members, 'Permission sets');
      moved((g) => g.muting, 'Muting permission set');
    }
    const review = compareAccess(was?.file, is?.file, fields);
    if (!notes.length && !review.changes.length && review.status === 'changed') return [];
    const missing = [...new Set([...(was?.missing ?? []), ...(is?.missing ?? [])])];
    if (missing.length) notes.push(`Not in this project, so their access is not included: ${missing.join(', ')}.`);
    // The entry is gone from the group's total, not from a profile file.
    review.changes.forEach((c) => { c.entryRemoved = false; });
    return [{ ...review, notes }];
  });
}

const ACCESS_FLAGS = new Set(['enabled', 'visible', 'accessible', 'readable']);
const OFF: Record<string, string> = { visibility: 'None' };
const isOff = (value: string) => ['false', 'None', 'Hidden'].includes(value);

function eachKey<T>(
  before: Map<string, T>, after: Map<string, T>,
  visit: (key: string, before: T | undefined, after: T | undefined, removed: boolean) => void,
) {
  for (const key of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    visit(key, before.get(key), after.get(key), before.has(key) && !after.has(key));
  }
}

function fieldLevels(file: AccessFile | undefined, fields: ReadonlyMap<string, FieldInfo>): Map<string, FieldLevel> {
  const map = new Map<string, FieldLevel>();
  for (const f of file?.fields ?? []) {
    const level = effectiveLevel(f, fields);
    if (rank(level) >= rank(map.get(f.name) ?? 'none')) map.set(f.name, level);
  }
  return map;
}

function objectFlags(file: AccessFile | undefined): Map<string, Set<ObjectFlag>> {
  const map = new Map<string, Set<ObjectFlag>>();
  for (const o of file?.objects ?? []) map.set(o.name, new Set([...(map.get(o.name) ?? []), ...o.flags]));
  return map;
}

function namedValues(file: AccessFile | undefined) {
  return new Map((file?.named ?? []).map((n) => [`${n.section}:${n.name}`, n]));
}

const KIND_LABEL: Record<HolderKind, string> = {
  profile: 'Profile', permissionset: 'Permission set', mutingpermissionset: 'Muting permission set', permissionsetgroup: 'Permission set group',
};
const escape = (text: string) => text.replace(/[\\`*_{}[\]<>|#]/g, '\\$&').replace(/\s+/g, ' ');

export function renderReview(reviews: HolderReview[], base: string, unreadable: string[] = [], groups: HolderReview[] = []): string {
  const shown = reviews.filter((r) => r.changes.length || r.status !== 'changed');
  const count = (d: Direction) => shown.reduce((n, r) => n + r.changes.filter((c) => c.direction === d).length, 0);
  const lines = ['# Access changes', '', `Your saved files compared with \`${base.replace(/`/g, '')}\`.`, ''];

  if (unreadable.length) {
    lines.push('## Not compared', '', 'These files are not valid XML, so their access changes are missing below.', '');
    lines.push(...unreadable.map((p) => `- ${escape(p)}`), '');
  }
  if (!shown.length && !groups.length) {
    lines.push(unreadable.length ? 'No access changes in the other files.' : 'No access changes.');
    return lines.join('\n') + '\n';
  }
  if (shown.length) lines.push(`**${count('gained')} gained, ${count('lost')} lost, ${count('changed')} other** in ${shown.length} ${shown.length === 1 ? 'file' : 'files'}.`, '');
  if (groups.length) lines.push(`${groups.length} permission set ${groups.length === 1 ? 'group is' : 'groups are'} affected. Group changes show what people in the group gain or lose in total, after muting.`, '');

  const risky = shown.flatMap((r) => r.changes.filter((c) => c.highRisk).map((c) => ({ r, c })));
  // A risky grant in a permission set is already listed above, so don't repeat it for each group that holds the set.
  const listed = new Set(risky.map(({ c }) => `${c.what}|${c.detail}`));
  risky.push(...groups.flatMap((r) => r.changes.filter((c) => c.highRisk && !listed.has(`${c.what}|${c.detail}`)).map((c) => ({ r, c }))));
  if (risky.length) {
    lines.push('## Check these first', '', 'These grants reach many records or admin features.', '');
    lines.push(...risky.map(({ r, c }) => `- **${escape(r.name)}** (${KIND_LABEL[r.kind].toLowerCase()}): ${escape(c.what)}, ${escape(c.detail)}`), '');
  }
  for (const review of [...shown, ...groups]) {
    const status = { added: ' (new)', deleted: ' (deleted)', changed: '' }[review.status];
    lines.push(`## ${KIND_LABEL[review.kind]}: ${escape(review.name)}${status}`, '');
    if (review.notes?.length) lines.push(...review.notes.map((n) => `- ${escape(n)}`), '');
    if (!review.changes.length) {
      lines.push(review.notes?.length ? 'The access people get from this group stays the same.' : 'No access is granted by this file.', '');
      continue;
    }
    lines.push('| Change | Item | Detail |', '| --- | --- | --- |');
    for (const direction of ['gained', 'lost', 'changed'] as const) {
      for (const c of review.changes.filter((x) => x.direction === direction)) {
        const label = { gained: 'Gained', lost: 'Lost', changed: 'Other' }[direction];
        lines.push(`| ${label} | ${escape(c.what)} | ${escape(c.detail)} |`);
      }
    }
    lines.push('');
    if (review.kind === 'profile' && review.status === 'changed' && review.changes.some((c) => c.entryRemoved)) {
      lines.push('Some entries were removed from this profile. Deploying a profile usually leaves unlisted access as it is in the org, so set those entries to false if you want to take the access away.', '');
    }
  }
  return lines.join('\n');
}
