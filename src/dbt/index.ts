import { createContract, physicalName, prepareContract, primaryKeys, resolveReference, selectObject } from '../core.ts';
import type { DataContract, Diagnostic, ImportOptions, Scalar, SchemaObject, SchemaProperty } from '../types.ts';
import { pointer } from '../model.ts';
import { ensureUnique, readDbt, type DbtColumn, type DbtConstraint, type DbtModel, type DbtProperties, type DbtTest } from './native.ts';
import { canonicalType, importType, sqlType } from './sql.ts';

export type { DbtColumn, DbtConstraint, DbtModel, DbtProperties, DbtTest } from './native.ts';

export interface DbtOptions {
  /** Select one ODCS schema object. The default includes all models. */
  object?: string;
}

function identifier(item: { name: string; physicalName?: string }): string {
  const value = physicalName(item);
  if (!/^[a-zA-Z_]\w*$/.test(value)) throw new Error(`Set a dbt-compatible physicalName for ${item.name}`);
  return value;
}

function metadata(item: SchemaObject | SchemaProperty) {
  const odcs = {
    ...(item.id && { id: item.id }),
    ...(item.name !== physicalName(item) && { name: item.name }),
    ...('classification' in item && item.classification && { classification: item.classification }),
  };
  return {
    ...(item.tags?.length && { tags: item.tags }),
    ...(Object.keys(odcs).length && { meta: { odcs } }),
  };
}

function column(property: SchemaProperty, singleKey: boolean): DbtColumn {
  const tests: DbtTest[] = [];
  const constraints: DbtConstraint[] = [];
  const quality = property.quality?.filter(rule => (!rule.type || rule.type === 'library') &&
    (rule.mustBe === 0 || rule.mustBeLessOrEqualTo === 0 || (rule.mustBeLessThan === 1 && rule.unit !== 'percent'))) ?? [];
  if (property.required || property.primaryKey) constraints.push({ type: 'not_null' });
  if (constraints.length || quality.some(rule => rule.metric === 'nullValues')) tests.push('not_null');
  if (property.unique && !singleKey) constraints.push({ type: 'unique' });
  if (property.unique || singleKey || quality.some(rule => rule.metric === 'duplicateValues')) tests.push('unique');
  const allowed = property.enum?.map(entry => entry.value)
    ?? quality.find(rule => rule.metric === 'invalidValues')?.arguments?.validValues;
  if (Array.isArray(allowed) && allowed.length) {
    const values: Scalar[] = allowed.filter(v => v != null);
    const quote = values.every(v => typeof v === 'string');
    if (!values.length || (!quote && values.some(v => typeof v !== 'number' && typeof v !== 'boolean'))) {
      throw new Error(`Expected homogeneous dbt accepted_values for ${property.name}`);
    }
    // dbt's default accepted_values macro wraps strings in single quotes verbatim.
    if (values.some(value => typeof value === 'string' &&
      (/['\\\0]/.test(value) || /^\s*(?:env_var|var|ref|source|doc)\s*\(/.test(value)))) {
      throw new Error(`Use literal dbt accepted_values without SQL escapes or macros for ${property.name}`);
    }
    tests.push({ accepted_values: { arguments: { values, quote } } });
  }
  const config = metadata(property);
  return {
    name: identifier(property), data_type: sqlType(property),
    ...(property.description && { description: property.description }),
    ...(Object.keys(config).length && { config }),
    ...(constraints.length && { constraints }),
    ...(tests.length && { data_tests: tests }),
  };
}

function makeModel(contract: DataContract, object: SchemaObject): DbtModel {
  if (!object.properties?.length) throw new Error(`Define columns for dbt model ${object.name}`);
  const keys = primaryKeys(object).map(identifier);
  const columns = object.properties.map(p => column(p, keys.length === 1 && !!p.primaryKey));
  ensureUnique(columns, 'column');
  const constraints: DbtConstraint[] = [];
  if (keys.length) constraints.push({ type: 'primary_key', columns: keys });

  function resolve(ref: string) {
    const match = resolveReference(contract, ref);
    if (!match?.property || !match.object.properties?.includes(match.property)) {
      throw new Error(`Expected a top-level dbt column reference, received ${ref}`);
    }
    return { model: identifier(match.object), column: identifier(match.property) };
  }

  function relate(local: string[], target: string | string[]): void {
    const refs = [target].flat().map(resolve);
    if (!refs.length || local.length !== refs.length || refs.some(r => r.model !== refs[0].model)) {
      throw new Error('A dbt foreign key requires a matching set of columns on one target model');
    }
    const to = `ref('${refs[0].model}')`;
    if (local.length === 1) {
      const source = columns.find(c => c.name === local[0]);
      if (!source) throw new Error(`Unknown dbt column ${local[0]}`);
      (source.data_tests ??= []).push({ relationships: { arguments: { to, field: refs[0].column } } });
    } else {
      constraints.push({ type: 'foreign_key', columns: local, to, to_columns: refs.map(ref => ref.column) });
    }
  }

  for (const p of object.properties) {
    for (const rel of p.relationships ?? []) relate([identifier(p)], rel.to);
  }
  for (const rel of object.relationships ?? []) {
    const local = [rel.from].flat().map(resolve);
    if (local.some(r => r.model !== identifier(object))) throw new Error(`Expected references from ${object.name}`);
    relate(local.map(r => r.column), rel.to);
  }
  return {
    name: identifier(object), config: { contract: { enforced: true }, ...metadata(object) },
    ...(object.description && { description: object.description }),
    ...(constraints.length && { constraints }), columns,
  };
}

/** Generate a dbt model properties document. Serialize with a YAML writer for schema.yml. */
export function toDbt(contract: DataContract, options: DbtOptions = {}): DbtProperties {
  const prepared = prepareContract(contract);
  const objects = options.object === undefined ? prepared.schema : [selectObject(prepared, options.object)];
  if (!objects?.length) throw new Error('Define at least one schema object for dbt');
  const models = objects.map(object => makeModel(prepared, object));
  ensureUnique(models, 'model');
  if (/\{[{%#]/.test(JSON.stringify(models))) throw new Error('Expected literal dbt values without Jinja expressions');
  return { version: 2, models };
}

function annotations(item: DbtColumn | DbtModel) {
  const odcs = item.config?.meta?.odcs;
  return {
    name: odcs?.name ?? item.name,
    ...(odcs?.name && { physicalName: item.name }),
    ...(odcs?.id && { id: odcs.id }),
    ...(item.description && { description: item.description }),
    ...(item.config?.tags?.length && { tags: item.config.tags }),
  };
}

function modelConstraints(model: DbtModel): DbtConstraint[] {
  return [...(model.constraints ?? []), ...model.columns.flatMap(c =>
    (c.constraints ?? []).map(rule => ({ ...rule, columns: [c.name] })))];
}

function importModel(model: DbtModel): SchemaObject {
  const constraints = modelConstraints(model);
  const keys = constraints.filter(c => c.type === 'primary_key');
  if (keys.length > 1) throw new Error(`Expected one primary key for dbt model ${model.name}`);
  for (const rule of constraints) {
    for (const column of rule.columns ?? []) {
      if (!model.columns.some(c => c.name === column)) throw new Error(`Unknown dbt column ${model.name}.${column}`);
    }
  }
  const properties = model.columns.map((c): SchemaProperty => {
    const key = keys[0]?.columns?.indexOf(c.name) ?? -1;
    const checked = (type: 'not_null' | 'unique') => c.data_tests?.includes(type) ||
      constraints.some(rule => rule.type === type && rule.columns?.includes(c.name) && (type !== 'unique' || rule.columns.length === 1));
    const classification = c.config?.meta?.odcs.classification;
    const accepted = c.data_tests?.find(t => typeof t === 'object' && 'accepted_values' in t);
    return {
      ...(c.data_type && importType(c.data_type)), ...annotations(c),
      ...(classification && { classification }),
      ...(key >= 0 && { primaryKey: true, primaryKeyPosition: key + 1 }),
      ...((key >= 0 || checked('not_null')) && { required: true }),
      ...(checked('unique') && { unique: true }),
      ...(accepted && typeof accepted === 'object' && 'accepted_values' in accepted &&
        { enum: accepted.accepted_values.arguments.values.map(value => ({ value })) }),
    };
  });
  return {
    ...annotations(model), physicalType: 'table', logicalType: 'object', properties,
    ...(model.config.alias && model.config.alias !== model.name && { physicalName: model.config.alias }),
  };
}

function targetName(to: string): string | undefined {
  return /^(?:\{\{\s*)?ref\(\s*['"]([^'"]+)['"]\s*\)(?:\s*\}\})?$/.exec(to.trim())?.[1];
}

/** Read model properties or a manifest, accepting YAML, JSON and parsed objects. */
export function fromDbt(input: unknown, options?: ImportOptions): DataContract {
  const { models } = readDbt(input);
  if (!models.length) throw new Error('Expected at least one dbt model');
  const schema = models.map(importModel);
  for (const [i, model] of models.entries()) {
    const object = schema[i];
    function relate(local: string[], to: string, remote: string[]): void {
      const target = models.findIndex(m => m.name === targetName(to));
      // Keep references local to the selected document.
      if (target < 0) return;
      const columns = (index: number, names: string[]) => names.map(name => {
        const position = models[index].columns.findIndex(c => c.name === name);
        if (position < 0) throw new Error(`Unknown dbt relationship column ${name}`);
        return schema[index].properties![position];
      });
      const from = columns(i, local);
      const refs = columns(target, remote).map(c => `${schema[target].name}.${c.name}`);
      if (!from.length || from.length !== refs.length) throw new Error('Expected matching dbt foreign key columns');
      if (from.length === 1) (from[0].relationships ??= []).push({ to: refs[0] });
      else (object.relationships ??= []).push({ from: from.map(c => `${object.name}.${c.name}`), to: refs });
    }
    for (const rule of modelConstraints(model)) {
      if (rule.type === 'foreign_key' && rule.to) relate(rule.columns ?? [], rule.to, rule.to_columns ?? []);
    }
    for (const c of model.columns) {
      for (const test of c.data_tests ?? []) {
        if (typeof test === 'object' && 'relationships' in test) {
          const { to, field } = test.relationships.arguments;
          relate([c.name], to, [field]);
        }
      }
    }
  }
  return createContract(schema, options);
}

function testKey(test: DbtTest): string {
  if (typeof test === 'string') return test;
  if ('relationships' in test) {
    const { to, field } = test.relationships.arguments;
    return `relationships(${targetName(to) ?? to}.${field})`;
  }
  const { values, quote } = test.accepted_values.arguments;
  return `accepted_values(${values.map(value => JSON.stringify(value)).sort().join(',')}, quote=${quote !== false})`;
}

function constraintKey(c: DbtConstraint): string {
  return JSON.stringify([c.type, c.columns, c.to && (targetName(c.to) ?? c.to), c.to_columns]);
}

/** Compare by name, ignoring declaration order and presentation metadata. */
export function checkDbt(contract: DataContract, input: unknown, options: DbtOptions = {}): Diagnostic[] {
  const expected = toDbt(contract, options).models;
  const issues: Diagnostic[] = [];
  const report = (path: string, code: string, message: string) => issues.push({ path, code, message, severity: 'error' });
  let document: ReturnType<typeof readDbt>;
  try {
    document = readDbt(input);
  } catch (error) {
    return [{ path: '', code: 'dbt.invalid', message: String(error), severity: 'error' }];
  }
  const { models: actual, manifestKeys } = document;
  for (const model of expected) {
    const index = actual.findIndex(m => (m.config.alias ?? m.name) === model.name);
    if (index < 0) {
      report(manifestKeys ? '/nodes' : '/models', 'dbt.missingModel', `Missing dbt model ${model.name}`);
      continue;
    }
    const found = actual[index];
    const path = manifestKeys ? pointer('/nodes', manifestKeys[index]) : `/models/${index}`;
    const columnPath = (pos: number) => pointer(path + '/columns', manifestKeys ? found.columns[pos].name : pos);
    if (!found.config.contract.enforced) report(path + '/config/contract/enforced', 'dbt.enforcement', `Enable the model contract for ${model.name}`);
    const rules = new Set(modelConstraints(found).map(constraintKey));
    for (const rule of modelConstraints(model)) {
      if (!rules.has(constraintKey(rule))) report(path + '/constraints', 'dbt.constraint', `Expected ${rule.type} on ${model.name} (${rule.columns?.join(', ')})`);
    }
    for (const column of model.columns) {
      const pos = found.columns.findIndex(c => c.name === column.name);
      const name = `${model.name}.${column.name}`;
      if (pos < 0) {
        report(path + '/columns', 'dbt.missingColumn', `Missing dbt column ${name}`);
        continue;
      }
      const field = found.columns[pos], location = columnPath(pos);
      if (canonicalType(column.data_type) !== canonicalType(field.data_type)) {
        report(location + '/data_type', 'dbt.type', `Expected ${column.data_type} for ${name}, found ${field.data_type || 'an untyped column'}`);
      }
      const tests = new Set(field.data_tests?.map(testKey));
      for (const key of column.data_tests?.map(testKey) ?? []) {
        if (!tests.has(key)) report(manifestKeys ? location : location + '/data_tests', 'dbt.test', `Expected ${key} for ${name}`);
      }
    }
    for (const [pos, field] of found.columns.entries()) {
      if (!model.columns.some(c => c.name === field.name)) report(columnPath(pos), 'dbt.extraColumn', `Unexpected dbt column ${model.name}.${field.name}`);
    }
  }
  return issues;
}
