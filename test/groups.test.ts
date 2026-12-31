import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { applyEdits, check, safeEdits } from '../src/core/checks.ts';
import type { AccessFile } from '../src/core/access.ts';
import { groupAccess, parseHolder, toModel, type GroupFile } from '../src/core/groups.ts';
import { compareGroups, renderReview } from '../src/core/review.ts';
import { whichGroups } from '../src/core/who.ts';

const SAMPLE = new URL('../sample/', import.meta.url).pathname;
const MAIN = 'force-app/main/default';
const read = (path: string) => readFileSync(join(SAMPLE, MAIN, path), 'utf8');
const model = toModel(readdirSync(join(SAMPLE, MAIN), { recursive: true, encoding: 'utf8' })
  .filter((p) => /\.(profile|permissionset|mutingpermissionset|permissionsetgroup)-meta\.xml$/.test(p)).map((p) => parseHolder(read(p), p)));
const none = new Map();

const wrap = (body: string) => `<X>\n${body}\n</X>\n`;
const set = (name: string, body: string) => parseHolder(wrap(body), `${name}.permissionset-meta.xml`) as AccessFile;
const mute = (name: string, body: string) => parseHolder(wrap(body), `${name}.mutingpermissionset-meta.xml`) as AccessFile;
const group = (name: string, sets: string[], muting: string[] = []) => parseHolder(
  wrap([...muting.map((m) => `<mutingPermissionSets>${m}</mutingPermissionSets>`), ...sets.map((s) => `<permissionSets>${s}</permissionSets>`)].join('\n')),
  `${name}.permissionsetgroup-meta.xml`) as GroupFile;
const field = (name: string, editable: boolean, readable: boolean) =>
  `<fieldPermissions><editable>${editable}</editable><field>${name}</field><readable>${readable}</readable></fieldPermissions>`;
const object = (name: string, ...flags: string[]) =>
  `<objectPermissions>${flags.map((f) => `<${f}>true</${f}>`).join('')}<object>${name}</object></objectPermissions>`;
const user = (name: string) => `<userPermissions><enabled>true</enabled><name>${name}</name></userPermissions>`;

test('a group adds up its sets, then takes away what is muted', () => {
  const access = [
    set('A', field('Account.X__c', false, true) + object('Account', 'allowRead') + user('ApiEnabled')),
    set('B', field('Account.X__c', true, true) + object('Account', 'allowRead', 'allowEdit', 'allowDelete') + user('RunReports')),
    mute('M', field('Account.X__c', true, false) + object('Account', 'allowDelete') + user('ApiEnabled')),
  ];
  const open = groupAccess(group('G', ['A', 'b']), access);
  assert.deepEqual([open.file.fields[0]!.editable, open.file.fields[0]!.readable], [true, true]);
  const muted = groupAccess(group('G', ['A', 'B'], ['M']), access).file;
  assert.deepEqual([muted.fields[0]!.editable, muted.fields[0]!.readable], [false, true]);
  assert.deepEqual([...muted.objects[0]!.flags].sort(), ['allowEdit', 'allowRead']);
  assert.deepEqual(muted.named.map((n) => [n.name, n.flags.get('enabled')]), [['ApiEnabled', 'false'], ['RunReports', 'true']]);
  assert.equal(access[1]!.objects[0]!.flags.size, 3, 'the permission set itself is untouched');
});

test('muting Read mutes everything that depends on it', () => {
  const access = [
    set('A', field('Account.X__c', true, true) + object('Account', 'allowRead', 'allowEdit', 'allowDelete', 'viewAllRecords', 'modifyAllRecords')),
    mute('M', field('Account.X__c', false, true) + object('Account', 'allowRead')),
  ];
  const { file } = groupAccess(group('G', ['A'], ['M']), access);
  assert.equal(file.objects[0]!.flags.size, 0);
  assert.deepEqual([file.fields[0]!.editable, file.fields[0]!.readable], [false, false]);
});

test('who has access shows the group result, what it mutes and where it comes from', () => {
  const groups = model.groups.map((g) => groupAccess(g, model.access));
  const rows = (target: { field?: string; object?: string }) =>
    whichGroups(target, groups, none).map((g) => [g.result.group.name, g.access, g.muted, g.from.sort(), g.result.missing]);
  assert.deepEqual(rows({ field: 'Invoice__c.Amount__c' }), [
    ['Auditors', 'Read', '', ['Invoice_Viewer'], ['Audit_Tools']],
    ['Finance', 'Read', 'Edit', ['Billing_Team', 'Invoice_Viewer'], []],
  ]);
  assert.deepEqual(rows({ object: 'Invoice__c' })[1]!.slice(0, 3), ['Finance', 'Read, Create', 'Delete']);
  assert.deepEqual(rows({ field: 'Account.Nope__c' }), []);
});

test('checks group files', () => {
  const path = 'permissionsetgroups/Auditors.permissionsetgroup-meta.xml';
  const source = read(path);
  const found = check(source, path, none, new Set(), model);
  assert.deepEqual(found.map((f) => f.check), ['duplicate-entry', 'unknown-permission-set']);
  const fixed = applyEdits(source, safeEdits(found));
  assert.equal(source.split('\n').length - fixed.split('\n').length, 1);
  assert.deepEqual(check(fixed, path, none, new Set(), model).map((f) => f.check), ['unknown-permission-set']);
  const finance = 'permissionsetgroups/Finance.permissionsetgroup-meta.xml';
  assert.deepEqual(check(read(finance), finance, none, new Set(), model), []);
  const managed = wrap('<mutingPermissionSets>A__x</mutingPermissionSets><mutingPermissionSets>B__x</mutingPermissionSets><permissionSets>pkg__Admin</permissionSets>');
  assert.deepEqual(check(managed, finance, none, new Set(), model).map((f) => f.check), ['multiple-muting']);
});

test('checks muting files without applying the rules for granting access', () => {
  const path = 'mutingpermissionsets/Finance_Muting.mutingpermissionset-meta.xml';
  assert.deepEqual(check(read(path), path, none, new Set(), model).map((f) => [f.check, f.message.includes('Internal_Note__c')]),
    [['mute-without-effect', true]]);
  assert.deepEqual(check(read(path), path, none).map((f) => f.check), [], 'quiet when no group uses it');
});

test('review explains what group members gain and lose', () => {
  const a = set('A', field('Account.X__c', true, true));
  const b = set('B', user('ModifyAllData'));
  const m = mute('M', field('Account.X__c', true, false));
  const compare = (from: Parameters<typeof toModel>[0], to: Parameters<typeof toModel>[0]) => compareGroups(toModel(from), toModel(to), none);

  const [added] = compare([a, b, group('G', ['A'])], [a, b, group('G', ['A', 'B'])]);
  assert.deepEqual([added!.notes, added!.changes.map((c) => [c.direction, c.what, c.highRisk])],
    [['Permission sets added: B.'], [['gained', 'System permission ModifyAllData', true]]]);
  assert.match(renderReview([], 'main', [], [added!]), /Check these first[\s\S]*\*\*G\*\* \(permission set group\)/);

  const [muted] = compare([a, m, group('G', ['A'])], [a, m, group('G', ['A'], ['M'])]);
  assert.deepEqual(muted!.changes.map((c) => [c.direction, c.detail]), [['lost', 'Edit to Read']]);

  const editedSet = set('A', field('Account.X__c', false, true));
  assert.equal(compare([a, m, group('G', ['A'], ['M'])], [editedSet, m, group('G', ['A'], ['M'])]).length, 0, 'the change was already muted');
  assert.equal(compare([a, b, group('G', ['A'])], [a, b, group('G', ['A'])]).length, 0);
});
