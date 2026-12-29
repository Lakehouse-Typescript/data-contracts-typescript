import { parse } from 'yaml';
import type { Scalar } from '../types.ts';

export type DbtTest = 'not_null' | 'unique'
  | { accepted_values: { arguments: { values: Scalar[]; quote?: boolean } } }
  | { relationships: { arguments: { to: string; field: string } } };
export interface DbtConstraint {
  type: string;
  columns?: string[];
  to?: string;
  to_columns?: string[];
}
interface Metadata {
  tags?: string[];
  meta?: { odcs: { id?: string; name?: string; classification?: string } };
}
export interface DbtColumn {
  name: string;
  data_type: string;
  description?: string;
  config?: Metadata;
  constraints?: DbtConstraint[];
  data_tests?: DbtTest[];
}
export interface DbtModel {
  name: string;
  description?: string;
  config: Metadata & { contract: { enforced: boolean }; alias?: string };
  constraints?: DbtConstraint[];
  columns: DbtColumn[];
}
export interface DbtProperties {
  version: 2;
  models: DbtModel[];
}

type Row = Record<string, unknown>;

function record(value: unknown): Row {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a dbt mapping');
  return value as Row;
}

function rows(value: unknown, what: string): Row[] {
  if (!Array.isArray(value)) throw new Error(`Expected a list of dbt ${what}`);
  return value.map(record);
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function field(value: unknown, what: string): string {
  const result = optionalText(value);
  if (!result) throw new Error(`Expected a dbt ${what}`);
  return result;
}

function metadata(row: Row): Metadata {
  const config = record(row.config ?? {});
  const tags = config.tags ?? row.tags;
  const odcs = record(record(config.meta ?? row.meta ?? {}).odcs ?? {});
  const id = optionalText(odcs.id), name = optionalText(odcs.name), classification = optionalText(odcs.classification);
  return {
    ...(Array.isArray(tags) && tags.length && tags.every(tag => typeof tag === 'string') ? { tags } : {}),
    ...(id || name || classification ? { meta: { odcs: { id, name, classification } } } : {}),
  };
}

function constraints(value: unknown): DbtConstraint[] {
  return rows(value ?? [], 'constraints').map(c => {
    const result: DbtConstraint = { type: field(c.type, 'constraint type') };
    for (const key of ['columns', 'to_columns'] as const) {
      const names = c[key];
      if (names == null) continue;
      if (!Array.isArray(names) || names.some(v => !optionalText(v))) throw new Error(`Invalid dbt constraint ${key}`);
      result[key] = names;
    }
    if (c.to != null) result.to = field(c.to, 'reference');
    return result;
  });
}

function test(name: string, options: Row): DbtTest | undefined {
  const config = record(options.config ?? {});
  // A filtered or disabled test cannot provide a column-wide guarantee.
  if (config.enabled === false || config.where || options.where || String(config.severity ?? options.severity).toLowerCase() === 'warn') return;
  const args = record(options.arguments ?? options);
  switch (name.replace(/^dbt\./, '')) {
    case 'unique': return 'unique';
    case 'not_null': return 'not_null';
    case 'accepted_values': {
      const values = args.values;
      if (!Array.isArray(values) || !values.length || values.some(v =>
        v !== null && typeof v !== 'string' && typeof v !== 'boolean' && !Number.isFinite(v))) {
        throw new Error('Expected scalar values for dbt accepted_values');
      }
      return { accepted_values: { arguments: { values, quote: args.quote !== false } } };
    }
    case 'relationships': {
      const to = field(args.to, 'relationship target');
      return { relationships: { arguments: { to, field: field(args.field, 'relationship field') } } };
    }
  }
}

function tests(column: Row): DbtTest[] {
  if (column.data_tests && column.tests) throw new Error('Choose data_tests or tests on each dbt column');
  const values = column.data_tests ?? column.tests ?? [];
  if (!Array.isArray(values)) throw new Error('Expected a list of dbt tests');
  const result: DbtTest[] = [];
  for (const value of values) {
    const entries = typeof value === 'string' ? [[value, {}] as const] : Object.entries(record(value));
    for (const [name, options] of entries) {
      const parsed = test(name, record(options ?? {}));
      if (parsed) result.push(parsed);
    }
  }
  return result;
}

export function ensureUnique(items: { name: string }[], kind: string): void {
  const seen = new Set<string>();
  for (const { name } of items) {
    if (seen.has(name.toLowerCase())) throw new Error(`Duplicate dbt ${kind} ${name}`);
    seen.add(name.toLowerCase());
  }
}

function readModel(row: Row, manifest: boolean): DbtModel {
  const name = field(row.name, 'model name');
  const config = record(row.config ?? {});
  const contract = record(config.contract ?? row.contract ?? {});
  const alias = optionalText(config.alias ?? row.alias);
  const inputs = manifest ? Object.values(record(row.columns ?? {})).map(record) : rows(row.columns ?? [], 'columns');
  const columns = inputs.map(c => ({
    name: field(c.name, 'column name'), data_type: optionalText(c.data_type) ?? '',
    description: optionalText(c.description), config: metadata(c), constraints: constraints(c.constraints),
    data_tests: tests(c),
  }));
  ensureUnique(columns, 'column');
  return {
    name, description: optionalText(row.description), columns,
    config: { ...metadata(row), contract: { enforced: contract.enforced === true }, ...(alias ? { alias } : {}) },
    constraints: constraints(row.constraints),
  };
}

export function readDbt(input: unknown): { models: DbtModel[]; manifestKeys?: string[] } {
  const doc = record(typeof input === 'string' ? parse(input, { maxAliasCount: 50 }) : input);
  let models: DbtModel[];
  let manifestKeys: string[] | undefined;
  if (doc.nodes !== undefined) {
    const nodes = Object.entries(record(doc.nodes)).map(([key, value]) => [key, record(value)] as const);
    const entries = new Map<string, DbtModel>();
    for (const [key, node] of nodes) if (node.resource_type === 'model') entries.set(key, readModel(node, true));
    for (const [, node] of nodes) {
      if (node.resource_type !== 'test' || !node.test_metadata) continue;
      const model = entries.get(String(node.attached_node));
      const meta = record(node.test_metadata);
      const kwargs = record(meta.kwargs ?? {});
      const column = model?.columns.find(c => c.name === (node.column_name ?? kwargs.column_name));
      if (!column || (meta.namespace && meta.namespace !== 'dbt')) continue;
      const parsed = test(String(meta.name), { ...kwargs, config: node.config });
      if (parsed) column.data_tests!.push(parsed);
    }
    models = [...entries.values()];
    manifestKeys = [...entries.keys()];
  } else {
    if (doc.version != null && doc.version !== 2) throw new Error('Expected dbt properties version 2');
    models = rows(doc.models, 'models').map(row => readModel(row, false));
  }
  ensureUnique(models, 'model');
  ensureUnique(models.map(model => ({ name: model.config.alias ?? model.name })), 'model alias');
  return { models, manifestKeys };
}
