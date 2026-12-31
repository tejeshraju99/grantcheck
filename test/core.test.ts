import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseAccess } from '../src/core/access.ts';
import { applyEdits, check, safeEdits } from '../src/core/checks.ts';
import { fieldKeyFromPath, parseField, type FieldInfo } from '../src/core/fields.ts';
import { compareAccess, renderReview } from '../src/core/review.ts';
import { whoCanAccessField, whoCanAccessObject } from '../src/core/who.ts';
import { changedAccessFiles, resolveCommit } from '../src/git.ts';

const SAMPLE = new URL('../sample/', import.meta.url).pathname;
const MAIN = 'force-app/main/default';
const BILLING = `${MAIN}/permissionsets/Billing_Team.permissionset-meta.xml`;
const read = (path: string) => readFileSync(join(SAMPLE, path), 'utf8');
const all = readdirSync(SAMPLE, { recursive: true, encoding: 'utf8' });
const fields = new Map<string, FieldInfo>(all.filter((p) => fieldKeyFromPath(p)).map((p) => {
  const info = parseField(read(p), p);
  return [info.key, info];
}));
const accessFiles = all.filter((p) => /\.(profile|permissionset)-meta\.xml$/.test(p)).map((p) => parseAccess(read(p), p));
const set = (body: string) => `<?xml version="1.0"?>\n<PermissionSet>\n${body}\n</PermissionSet>\n`;
const run = (source: string, path = 'a.permissionset-meta.xml') => check(source, path, fields);
const ids = (source: string) => run(source).map((f) => f.check);
const field = (name: string, editable: boolean, readable: boolean) =>
  `    <fieldPermissions><editable>${editable}</editable><field>${name}</field><readable>${readable}</readable></fieldPermissions>`;

test('finds each planted problem in the sample permission set', () => {
  assert.deepEqual(run(read(BILLING)).map((f) => [f.check, f.message.split(' ')[0]]), [
    ['required-field', 'Invoice__c.Account__c'],
    ['edit-without-read', 'Invoice__c.Amount__c'],
    ['unknown-field', 'Invoice__c.Old_Code__c'],
    ['read-only-field', 'Invoice__c.Total__c'],
    ['duplicate-entry', 'Invoice__c.Internal_Note__c'],
    ['field-without-object', 'This'],
    ['object-dependency', 'Invoice__c:'],
  ]);
});

test('clean files have no findings', () => {
  assert.deepEqual(ids(read(`${MAIN}/permissionsets/Invoice_Viewer.permissionset-meta.xml`)), []);
  assert.deepEqual(ids(read(`${MAIN}/profiles/Sales %26 Service.profile-meta.xml`)), []);
});

test('safe fixes change only the affected lines and nobody\'s access', () => {
  const source = read(BILLING);
  const fixed = applyEdits(source, safeEdits(run(source)));
  const before = source.split('\n');
  const after = fixed.split('\n');
  assert.equal(before.length - after.length, 10); // two five-line blocks
  assert.ok(fixed.includes('<!-- Finance team: keep this comment -->'));
  assert.deepEqual(compareAccess(parseAccess(source, BILLING), parseAccess(fixed, BILLING), fields).changes, []);
  assert.deepEqual(after.filter((l) => !before.includes(l)), []);
  assert.deepEqual(run(fixed).map((f) => f.check), ['edit-without-read', 'unknown-field', 'field-without-object', 'object-dependency']);
  assert.deepEqual(safeEdits(run(fixed)), []);
});

test('Windows line endings and emoji before an entry do not shift edits', () => {
  const source = read(BILLING).replace('Finance team', 'Finance 💰 team').replace(/\n/g, '\r\n');
  const fixed = applyEdits(source, safeEdits(run(source)));
  assert.ok(!/[^\r]\n/.test(fixed));
  assert.equal(fixed.replace(/\r/g, ''),
    applyEdits(read(BILLING), safeEdits(run(read(BILLING)))).replace('Finance team', 'Finance 💰 team'));
});

test('every offered fix resolves its own finding', () => {
  const source = read(BILLING);
  for (const finding of run(source)) {
    for (const fix of finding.fixes) {
      const left = run(applyEdits(source, fix.edits)).filter((f) => f.check === finding.check);
      assert.deepEqual(left, [], `${finding.check}: ${fix.title}`);
    }
  }
});

test('missing flags are inserted in order with matching indentation', () => {
  const source = set('    <objectPermissions>\n        <modifyAllRecords>true</modifyAllRecords>\n        <object>Case</object>\n    </objectPermissions>');
  const [finding] = run(source);
  const fixed = applyEdits(source, finding!.fixes[0]!.edits);
  assert.deepEqual(run(fixed), []);
  assert.deepEqual(fixed.split('\n').slice(3, 9).map((l) => l.replace(/<\/.*/, '')), [
    '        <allowDelete>true', '        <allowEdit>true', '        <allowRead>true',
    '        <modifyAllRecords>true', '        <object>Case', '        <viewAllRecords>true',
  ]);
});

test('does not call fields unknown when the project can\'t tell', () => {
  const object = '<objectPermissions><allowRead>true</allowRead><object>X</object></objectPermissions>';
  const forObject = (o: string) => object.replace('X', o);
  assert.deepEqual(ids(set(field('Invoice__c.pkg__Code__c', false, true) + forObject('Invoice__c'))), [], 'managed package');
  assert.deepEqual(ids(set(field('Contact.Level__c', false, true) + forObject('Contact'))), [], 'object not in project');
  assert.deepEqual(ids(set(field('Account.Industry', false, true) + forObject('Account'))), [], 'standard field');
  assert.deepEqual(ids(set(field('Account.My_Field__c', false, true) + forObject('Account'))), ['unknown-field']);
});

test('Task and Event use the Activity field definitions', () => {
  const activity = new Map([['Activity.Topic__c', { key: 'Activity.Topic__c', required: true }]]);
  assert.equal(check(set(field('Task.Topic__c', false, true)), 'a.permissionset-meta.xml', activity)[0]!.check, 'required-field');
});

test('duplicates with different access are not a safe fix', () => {
  const source = set([field('Account.Tier__c', false, true), field('Account.Tier__c', true, true)].join('\n'));
  assert.ok(ids(source).includes('duplicate-entry'));
  assert.deepEqual(safeEdits(run(source)), []);
});

test('invalid XML is one finding, and disabled checks stay quiet', () => {
  assert.deepEqual(ids('<PermissionSet><label>'), ['invalid-xml']);
  assert.ok(!check(read(BILLING), BILLING, fields, new Set(['required-field'])).some((f) => f.check === 'required-field'));
});

test('lists who has access to a field and an object', () => {
  assert.deepEqual(whoCanAccessField('Invoice__c.Amount__c', accessFiles, fields).map((h) => [h.file.name, h.level]),
    [['Billing_Team', 'edit'], ['Sales & Service', 'edit'], ['Invoice_Viewer', 'read']]);
  assert.equal(whoCanAccessObject('Invoice__c', accessFiles).find((h) => h.file.name === 'Invoice_Viewer')!.access, 'Read');
  const viewAll = parseAccess(set('<objectPermissions><allowRead>true</allowRead><object>Lead</object><viewAllFields>true</viewAllFields></objectPermissions>'), 'v.permissionset-meta.xml');
  assert.deepEqual(whoCanAccessField('Lead.X__c', [viewAll], fields).map((h) => [h.level, h.via]), [['read', 'View All Fields']]);
});

test('review separates gained, lost, risky and uninterpreted changes', () => {
  const parse = (body: string) => parseAccess(set(body), 'A.profile-meta.xml');
  const review = compareAccess(
    parse(`${field('Account.Tier__c', true, true)}<userPermissions><enabled>false</enabled><name>ModifyAllData</name></userPermissions><loginIpRanges><startAddress>1.1.1.1</startAddress></loginIpRanges>`),
    parse('<userPermissions><enabled>true</enabled><name>ModifyAllData</name></userPermissions><tabVisibilities><tab>T|x</tab><visibility>DefaultOn</visibility></tabVisibilities>'));
  assert.deepEqual(review.changes.map((c) => [c.direction, c.what, c.highRisk]), [
    ['lost', 'Field Account.Tier__c', false],
    ['gained', 'Tab T|x', false],
    ['gained', 'System permission ModifyAllData', true],
    ['changed', 'Setting loginIpRanges', false],
  ]);
  const text = renderReview([review], 'main');
  assert.match(text, /\*\*2 gained, 1 lost, 1 other\*\*/);
  assert.match(text, /Check these first/);
  assert.match(text, /Tab T\\\|x/);
  assert.match(text, /set those entries to false/);
});

test('reordering entries is not an access change', () => {
  const a = field('Account.A__c', true, true), b = field('Account.B__c', false, true);
  const parse = (body: string) => parseAccess(set(body), 'A.permissionset-meta.xml');
  assert.deepEqual(compareAccess(parse(a + b), parse(b + a)).changes, []);
});

test('git finds changed, renamed, deleted and untracked files from a project subfolder', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'grantcheck-'));
  try {
    const project = join(dir, 'my project');
    cpSync(SAMPLE, project, { recursive: true });
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: dir, encoding: 'utf8' });
    git('init', '-q', '-b', 'main'); git('add', '.'); git('commit', '-qm', 'base');
    git('checkout', '-qb', 'work');
    const sets = join(project, MAIN, 'permissionsets');
    renameSync(join(sets, 'Invoice_Viewer.permissionset-meta.xml'), join(sets, 'Invoice_Reader.permissionset-meta.xml'));
    git('add', '.'); git('commit', '-qm', 'rename');
    writeFileSync(join(project, BILLING), read(BILLING).replace('<editable>true', '<editable>false'));
    rmSync(join(project, MAIN, 'profiles'), { recursive: true });
    writeFileSync(join(sets, 'Né.permissionset-meta.xml'), set(''));
    const { files } = await changedAccessFiles(project, await resolveCommit(project, 'main'));
    assert.deepEqual(files.map((f) => [f.status, f.path.split('/').at(-1), f.oldPath?.split('/').at(-1)]).sort(), [
      ['added', 'Né.permissionset-meta.xml', undefined],
      ['changed', 'Billing_Team.permissionset-meta.xml', undefined],
      ['changed', 'Invoice_Reader.permissionset-meta.xml', 'Invoice_Viewer.permissionset-meta.xml'],
      ['deleted', 'Sales %26 Service.profile-meta.xml', undefined],
    ]);
    await assert.rejects(resolveCommit(project, '--output=x'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
