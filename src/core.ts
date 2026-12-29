import { parseDocument, stringify } from 'yaml';
import { pointer } from './model.ts';
import { assertContract, ContractError, type ValidationOptions } from './validation.ts';
import type { DataContract, Diagnostic, ImportOptions, SchemaObject } from './types.ts';

export type * from './types.ts';
export { physicalName, primaryKeys, resolveReference, selectObject, type ReferenceTarget } from './model.ts';
export { assertContract, ContractError, validateContract, type ValidationOptions } from './validation.ts';

export const ODCS_VERSION = 'v3.2.0';

export function parseContract(source: string, options?: ValidationOptions): DataContract {
  let input: unknown;
  try {
    const document = parseDocument(source, { prettyErrors: false, stringKeys: true });
    const errors = [...document.errors, ...document.warnings];
    if (errors.length) throw new ContractError(errors.map(error => ({
      path: '', code: error.code, message: `${error.message} at offset ${error.pos[0]}`,
    })));
    input = document.toJS({ maxAliasCount: 100 });
  } catch (error) {
    if (error instanceof ContractError) throw error;
    throw new ContractError([{ path: '', code: 'parse', message: String(error) }]);
  }
  assertContract(input, options);
  return input;
}

export function stringifyContract(contract: DataContract, format: 'yaml' | 'json' = 'yaml'): string {
  assertContract(contract);
  return format === 'json' ? JSON.stringify(contract, null, 2) + '\n' : stringify(contract, { lineWidth: 0 });
}

export function createContract(schema: SchemaObject[], options: ImportOptions = {}): DataContract {
  const contract: DataContract = {
    apiVersion: ODCS_VERSION,
    kind: 'DataContract',
    id: options.id ?? options.name ?? schema[0]?.name ?? 'contract',
    version: options.version ?? '1.0.0',
    ...(options.name === undefined ? {} : { name: options.name }),
    schema,
  };
  assertContract(contract);
  return contract;
}

/** Resolves a copy using only caller-supplied values and inline defaults. */
export function prepareContract(
  contract: DataContract,
  variables: Readonly<Record<string, string | undefined>> = {},
): DataContract {
  assertContract(contract);
  const errors: Diagnostic[] = [];
  let changed = false;
  function resolve(input: unknown, path: string): unknown {
    if (Array.isArray(input)) return input.map((item, i) => resolve(item, pointer(path, i)));
    if (input && typeof input === 'object') {
      return Object.fromEntries(Object.entries(input).map(([key, value]) => [key, resolve(value, pointer(path, key))]));
    }
    if (typeof input !== 'string') return input;
    return input.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (token, name: string, fallback?: string) => {
      if (/\/quality\/\d+\/query$/.test(path) && ['property', 'object', 'table', 'column'].includes(name)) return token;
      const value = Object.hasOwn(variables, name) ? variables[name] : undefined;
      if (!value && fallback === undefined)
        errors.push({ path, code: 'variable', message: `Missing variable ${name}` });
      changed = true;
      return value || fallback || '';
    });
  }
  const result = resolve(contract, '');
  if (errors.length) throw new ContractError(errors);
  if (changed) assertContract(result);
  return result as DataContract;
}
