import type { FieldInfo } from './fields.ts';
import { childText, parseXml, type XmlElement } from './xml.ts';

export type HolderKind = 'profile' | 'permissionset' | 'mutingpermissionset' | 'permissionsetgroup';
export type FieldLevel = 'none' | 'read' | 'edit';

export const OBJECT_FLAGS = [
  'allowRead', 'allowCreate', 'allowEdit', 'allowDelete', 'viewAllRecords', 'modifyAllRecords', 'viewAllFields',
] as const;
export type ObjectFlag = (typeof OBJECT_FLAGS)[number];

export const FLAG_LABELS: Record<ObjectFlag, string> = {
  allowRead: 'Read', allowCreate: 'Create', allowEdit: 'Edit', allowDelete: 'Delete',
  viewAllRecords: 'View All Records', modifyAllRecords: 'Modify All Records', viewAllFields: 'View All Fields',
};

/** From Salesforce's ObjectPermissions reference: each permission needs the others to be on as well. */
export const REQUIRES: Partial<Record<ObjectFlag, ObjectFlag[]>> = {
  allowCreate: ['allowRead'],
  allowEdit: ['allowRead'],
  allowDelete: ['allowRead', 'allowEdit'],
  viewAllRecords: ['allowRead'],
  modifyAllRecords: ['allowRead', 'allowEdit', 'allowDelete', 'viewAllRecords'],
};

/** Sections made of a name plus on/off flags. Each value is the child element that holds the name. */
const NAMED_SECTIONS: Record<string, { key: string; label: string }> = {
  agentAccesses: { key: 'agentName', label: 'Agent' },
  applicationVisibilities: { key: 'application', label: 'App' },
  classAccesses: { key: 'apexClass', label: 'Apex class' },
  customMetadataTypeAccesses: { key: 'name', label: 'Custom metadata type' },
  customPermissions: { key: 'name', label: 'Custom permission' },
  customSettingAccesses: { key: 'name', label: 'Custom setting' },
  emailRoutingAddressAccesses: { key: 'name', label: 'Email routing address' },
  externalCredentialPrincipalAccesses: { key: 'externalCredentialPrincipal', label: 'External credential principal' },
  externalDataSourceAccesses: { key: 'externalDataSource', label: 'External data source' },
  flowAccesses: { key: 'flow', label: 'Flow' },
  pageAccesses: { key: 'apexPage', label: 'Visualforce page' },
  recordTypeVisibilities: { key: 'recordType', label: 'Record type' },
  servicePresenceStatusAccesses: { key: 'servicePresenceStatus', label: 'Service presence status' },
  tabSettings: { key: 'tab', label: 'Tab' },
  tabVisibilities: { key: 'tab', label: 'Tab' },
  userPermissions: { key: 'name', label: 'System permission' },
};

/** Descriptive text that grants nothing. */
const IGNORED_SECTIONS = new Set(['label', 'description', 'fullName']);

export interface FieldEntry { name: string; readable: boolean; editable: boolean; element: XmlElement }
export interface ObjectEntry { name: string; flags: Set<ObjectFlag>; element: XmlElement }
export interface NamedEntry { section: string; label: string; name: string; flags: Map<string, string>; element: XmlElement }

export interface AccessFile {
  kind: HolderKind;
  name: string;
  fields: FieldEntry[];
  objects: ObjectEntry[];
  named: NamedEntry[];
  /** Sections this tool does not interpret, normalised so a change is still noticed. */
  other: Map<string, string[]>;
}

const FILE_PATTERN = /([^/\\]+)\.(profile|permissionset|mutingpermissionset|permissionsetgroup)-meta\.xml$/;

export function holderFromPath(path: string): { kind: HolderKind; name: string } | undefined {
  const match = FILE_PATTERN.exec(path);
  if (!match) return undefined;
  let name = match[1]!;
  try { name = decodeURIComponent(name); } catch { /* keep the raw file name */ }
  return { kind: match[2] as HolderKind, name };
}

const isTrue = (value: string | undefined) => value === 'true';

export function parseAccess(source: string, path: string): AccessFile {
  const holder = holderFromPath(path);
  if (!holder || holder.kind === 'permissionsetgroup') throw new Error(`Not a profile or permission set: ${path}`);
  const file: AccessFile = { ...holder, fields: [], objects: [], named: [], other: new Map() };

  for (const element of parseXml(source).children) {
    const section = NAMED_SECTIONS[element.name];
    if (element.name === 'fieldPermissions') {
      const name = childText(element, 'field');
      if (name) {
        const editable = isTrue(childText(element, 'editable'));
        file.fields.push({ name, editable, readable: isTrue(childText(element, 'readable')), element });
      }
    } else if (element.name === 'objectPermissions') {
      const name = childText(element, 'object');
      if (name) {
        const flags = new Set(OBJECT_FLAGS.filter((f) => isTrue(childText(element, f))));
        file.objects.push({ name, flags, element });
      }
    } else if (section && childText(element, section.key)) {
      const flags = new Map(element.children
        .filter((c) => c.name !== section.key).map((c) => [c.name, c.text.trim()]));
      file.named.push({ section: element.name, label: section.label, name: childText(element, section.key)!, flags, element });
    } else if (!IGNORED_SECTIONS.has(element.name)) {
      const values = file.other.get(element.name) ?? [];
      values.push(normalise(element));
      file.other.set(element.name, values);
    }
  }
  return file;
}

function normalise(element: XmlElement): string {
  return element.children.length
    ? element.children.map((c) => `${c.name}=${normalise(c)}`).sort().join(';')
    : element.text.trim();
}

export function fieldLevel(entry: Pick<FieldEntry, 'readable' | 'editable'> | undefined): FieldLevel {
  return entry?.editable ? 'edit' : entry?.readable ? 'read' : 'none';
}

/** What an entry really gives: always-required fields need no grant, and some fields can never be edited. */
export function effectiveLevel(entry: FieldEntry | undefined, fields: ReadonlyMap<string, FieldInfo>): FieldLevel {
  const info = entry && fields.get(definitionKey(entry.name));
  if (info?.required) return 'none';
  const level = fieldLevel(entry);
  return level === 'edit' && info?.readOnlyBecause ? 'read' : level;
}

export const objectOf = (field: string) => field.slice(0, field.indexOf('.'));

/** Task and Event permissions point at fields that are stored under the Activity object. */
export const definitionKey = (field: string) => field.replace(/^(Task|Event)\./, 'Activity.');
