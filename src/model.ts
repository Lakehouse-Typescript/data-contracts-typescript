import type { DataContract, SchemaObject, SchemaProperty } from './types.ts';

export function physicalName(field: { name: string; physicalName?: string }): string {
  return field.physicalName ?? field.name;
}

export function primaryKeys(object: SchemaObject): SchemaProperty[] {
  const order = (field: SchemaProperty) =>
    field.primaryKeyPosition && field.primaryKeyPosition > 0 ? field.primaryKeyPosition : Infinity;
  return (object.properties ?? []).filter(field => field.primaryKey).sort((a, b) => order(a) - order(b));
}

export function selectObject(contract: DataContract, object?: string): SchemaObject {
  const objects = contract.schema ?? [];
  const matches = object === undefined ? objects : objects.filter(item =>
    [item.name, item.id, item.physicalName].includes(object));
  if (!matches.length) throw new Error(object === undefined ? 'Contract has no schema objects' : `Unknown schema object "${object}"`);
  if (matches.length > 1) throw new Error(`Select a unique schema object from ${matches.map(item => item.name).join(', ')}`);
  return matches[0];
}

export interface ReferenceTarget {
  object: SchemaObject;
  property?: SchemaProperty;
}

/** External contracts are supplied by the caller, keyed by the exact path before #. */
export function resolveReference(
  contract: DataContract,
  reference: string,
  external: Readonly<Record<string, DataContract>> = {},
): ReferenceTarget | undefined {
  const [file, fragment] = reference.split('#');
  if (fragment !== undefined && file && !Object.hasOwn(external, file)) return;
  const target = fragment !== undefined && file ? external[file] : contract;
  const path = (fragment ?? reference).replace(/^\//, '');
  const byId = path.startsWith('schema/');
  const segments = byId ? path.slice('schema/'.length).split('/') : path.split('.');
  const key = byId ? 'id' : 'name';
  const object = target.schema?.find(item => item[key] === segments[0]);
  if (!object) return;
  let property: SchemaProperty | undefined;
  for (let index = 1; index < segments.length; index++) {
    if (byId && (segments[index++] !== 'properties' || index >= segments.length)) return;
    property = (property ?? object).properties?.find(item => item[key] === segments[index]);
    if (!property) return;
  }
  return property ? { object, property } : { object };
}

export function pointer(path: string, key: string | number): string {
  return path + '/' + String(key).replaceAll('~', '~0').replaceAll('/', '~1');
}
