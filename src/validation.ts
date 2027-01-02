import { Ajv2019, type ErrorObject, type ValidateFunction } from 'ajv/dist/2019.js';
import { formatMatches } from './formats.ts';
import schema from './odcs.schema.json' with { type: 'json' };
import { physicalName, pointer, resolveReference } from './model.ts';
import type { DataContract, Diagnostic, Relationship, SchemaItemProperty, SchemaObject } from './types.ts';

export interface ValidationOptions {
  /** Require relationships to resolve, including those in supplied external contracts. */
  references?: boolean;
  external?: Readonly<Record<string, DataContract>>;
}

export class ContractError extends Error {
  readonly diagnostics: Diagnostic[];
  constructor(diagnostics: Diagnostic[]) {
    super(diagnostics.map(d => (d.path || '/') + ' ' + d.message).join('\n'));
    this.name = 'ContractError';
    this.diagnostics = diagnostics;
  }
}

let validateSchema: ValidateFunction<DataContract> | undefined;

function compile() {
  const ajv = new Ajv2019({ allErrors: true, strict: false, strictNumbers: true, ownProperties: true });
  // A template can carry a complete URL or timestamp. Check the final format after resolution.
  for (const name of ['date', 'date-time', 'uri']) {
    ajv.addFormat(name, (value: string) =>
      /\$\{[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}/.test(value) || formatMatches(name, value));
  }
  return ajv.compile<DataContract>(schema);
}

function schemaDiagnostics(errors: ErrorObject[]): Diagnostic[] {
  const result = new Map<string, Diagnostic>();
  // A failing conditional leaves its valid sibling properties unevaluated in draft 2019-09.
  const failed = new Set(errors.filter(e => e.keyword === 'if').map(e => e.instancePath));
  for (const { keyword, instancePath, params, message, schemaPath } of errors) {
    if (keyword === 'if') continue;
    if (keyword === 'unevaluatedProperties' && failed.has(instancePath)) continue;
    const key = params.missingProperty ?? params.additionalProperty ?? params.unevaluatedProperty;
    let path = key === undefined ? instancePath : pointer(instancePath, key);
    let detail = message ?? 'Invalid value';
    let code = keyword;
    if (keyword === 'additionalProperties' || keyword === 'unevaluatedProperties') {
      code = 'unknownProperty';
      detail = `Unknown property "${key}"`;
    } else if (keyword === 'enum') {
      detail = `Expected one of ${params.allowedValues.join(', ')}`;
    } else if (schemaPath.includes('DataQualityOperators') && (keyword === 'required' || keyword === 'anyOf')) {
      path = instancePath;
      code = 'operator';
      detail = 'Supply at least one comparison operator';
    }
    result.set(path + ':' + code, { path, code, message: detail });
  }
  return [...result.values()];
}

function semantics(contract: DataContract, options: ValidationOptions): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  function error(path: string, code: string, message: string) {
    diagnostics.push({ path, code, message });
  }

  function unique<T>(items: T[], path: string, key: string, read: (item: T) => unknown) {
    const seen = new Set();
    items.forEach((item, index) => {
      const value = read(item);
      if (value === undefined) return;
      if (seen.has(value)) error(`${path}/${index}/${key}`, 'duplicate', `Duplicate ${key} "${value}"`);
      seen.add(value);
    });
  }

  function visit(field: SchemaItemProperty | SchemaObject, path: string) {
    const properties = field.properties ?? [];
    unique(properties, path + '/properties', 'name', p => p.name);
    unique(properties, path + '/properties', 'physicalName', physicalName);
    unique(field.quality ?? [], path + '/quality', 'id', q => q.id);
    unique<Relationship>(field.relationships ?? [], path + '/relationships', 'id', r => r.id);
    const pattern = 'logicalTypeOptions' in field && field.logicalTypeOptions?.pattern;
    if (pattern) {
      try {
        new RegExp(pattern, 'u');
      } catch {
        error(path + '/logicalTypeOptions/pattern', 'pattern', 'Expected a valid regular expression');
      }
    }
    for (const key of ['primaryKeyPosition', 'partitionKeyPosition'] as const) {
      unique(properties, path + '/properties', key, p => p[key] === -1 ? undefined : p[key]);
      properties.forEach((p, i) => {
        if (p[key] !== undefined && p[key] !== -1 && p[key] < 1)
          error(`${path}/properties/${i}/${key}`, 'position', 'Positions start at 1, with -1 for an unset position');
      });
    }
    field.relationships?.forEach((rel, index) => {
      const base = `${path}/relationships/${index}`;
      if (rel.id !== undefined && !/^[^\s.#/\\@!%&^]+$/.test(rel.id))
        error(base + '/id', 'id', 'Expected a stable relationship ID');
      if (Array.isArray(rel.from) && Array.isArray(rel.to) && rel.from.length !== rel.to.length)
        error(base + '/to', 'arity', 'Composite foreign keys require equal numbers of source and target properties');
      if (!options.references) return;
      for (const side of ['from', 'to'] as const) {
        const value = rel[side];
        if (!value) continue;
        (Array.isArray(value) ? value : [value]).forEach((ref, i) => {
          if (!resolveReference(contract, ref, options.external)?.property)
            error(base + '/' + side + (Array.isArray(value) ? '/' + i : ''), 'reference', `Unresolved property "${ref}"`);
        });
      }
    });
    unique(properties, path + '/properties', 'id', p => p.id);
    properties.forEach((child, index) => visit(child, `${path}/properties/${index}`));
    if ('items' in field && field.items) visit(field.items, path + '/items');
    if ('map' in field && field.map) {
      visit(field.map.key, path + '/map/key');
      visit(field.map.value, path + '/map/value');
    }
    if (field.logicalType === 'vector' && !field.logicalTypeOptions?.dimensions)
      error(path + '/logicalTypeOptions/dimensions', 'dimensions', 'A vector requires dimensions');
    if ('enum' in field && field.enum) {
      unique(field.enum, path + '/enum', 'value', e => e.value);
      unique(field.enum, path + '/enum', 'id', e => e.id);
      field.enum.forEach(({ value }, i) => {
        const type = field.logicalType;
        if (!type) return;
        const valid = type === 'integer' ? Number.isInteger(value)
          : ['date', 'time', 'timestamp'].includes(type) ? typeof value === 'string'
          : value !== null && typeof value === type;
        if (!valid) error(`${path}/enum/${i}/value`, 'enumType', `Expected a ${type} value`);
      });
    }
  }

  unique(contract.schema ?? [], '/schema', 'name', item => item.name);
  unique(contract.schema ?? [], '/schema', 'id', item => item.id);
  unique(contract.servers ?? [], '/servers', 'id', server => server.id);
  contract.schema?.forEach((object, i) => visit(object, '/schema/' + i));
  return diagnostics;
}

function checkTree(value: unknown, path: string, ancestors: Set<object>): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return;
  if (typeof value !== 'object' || (!Array.isArray(value) && ![Object.prototype, null].includes(Object.getPrototypeOf(value))))
    throw new ContractError([{ path, code: 'value', message: 'Expected JSON-compatible data' }]);
  if (ancestors.has(value)) throw new ContractError([{ path, code: 'cycle', message: 'Circular contract value' }]);
  ancestors.add(value);
  for (const [key, child] of Object.entries(value)) {
    if (child !== undefined || Array.isArray(value)) checkTree(child, pointer(path, key), ancestors);
  }
  ancestors.delete(value);
}

export function validateContract(input: unknown, options: ValidationOptions = {}): Diagnostic[] {
  try {
    checkTree(input, '', new Set());
  } catch (error) {
    if (error instanceof ContractError) return error.diagnostics;
    throw error;
  }
  const validate = validateSchema ??= compile();
  if (!validate(input)) return schemaDiagnostics(validate.errors ?? []);
  return semantics(input, options);
}

export function assertContract(input: unknown, options?: ValidationOptions): asserts input is DataContract {
  const errors = validateContract(input, options);
  if (errors.length) throw new ContractError(errors);
}

export function isContractError(error: unknown): error is ContractError {
  return error instanceof ContractError;
}
