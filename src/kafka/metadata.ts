import type { SchemaItemProperty } from '../types.ts';

// Preserve the native details that ODCS models separately from logical types.
type Detail = 'avroName' | 'avroNamespace' | 'avroDefault' | 'avroNullLast' | 'avroOmitDefault'
  | 'jsonOpen' | 'jsonNonNullable' | 'jsonRootOptions' | 'format' | 'keyDetails';

export function remember(field: Pick<SchemaItemProperty, 'customProperties'>, key: Detail, value: unknown) {
  (field.customProperties ??= []).push({ property: 'kafka.' + key, value });
}

export function detail(field: Pick<SchemaItemProperty, 'customProperties'>, key: Detail) {
  return field.customProperties?.find(p => p.property === 'kafka.' + key)?.value;
}
