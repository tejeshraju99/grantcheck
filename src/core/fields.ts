import { child, childText, parseXml } from './xml.ts';

export interface FieldInfo {
  /** Object.Field, as stored in the project. */
  key: string;
  required: boolean;
  /** Why users can never edit the field, if that is the case. */
  readOnlyBecause?: string;
}

const PATH = /(?:^|[/\\])objects[/\\]([^/\\]+)[/\\]fields[/\\]([^/\\]+)\.field-meta\.xml$/;
const OBJECT_PATH = /(?:^|[/\\])objects[/\\]([^/\\]+)[/\\][^/\\]+\.object-meta\.xml$/;

export function fieldKeyFromPath(path: string): string | undefined {
  const match = PATH.exec(path);
  return match ? `${match[1]}.${match[2]}` : undefined;
}

export function objectFromPath(path: string): string | undefined {
  return OBJECT_PATH.exec(path)?.[1];
}

export function parseField(source: string, path: string): FieldInfo {
  const key = fieldKeyFromPath(path);
  if (!key) throw new Error(`Not a field file: ${path}`);
  const root = parseXml(source);
  const type = childText(root, 'type');
  const readOnlyBecause = child(root, 'formula') ? 'it is a formula field'
    : type === 'Summary' ? 'it is a roll-up summary field'
    : type === 'AutoNumber' ? 'it is an auto-number field'
    : undefined;
  return { key, required: childText(root, 'required') === 'true' || type === 'MasterDetail', readOnlyBecause };
}
