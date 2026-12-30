import { expectation, type QualityEvaluator, type QualityResult } from './quality.ts';
import type { DataQuality } from './types.ts';

export type LineageAssertion = {
  assertion: string;
  name: string;
  success: boolean;
  status: 'pass' | 'fail' | 'skip' | 'error';
  severity: 'error' | 'warn';
  column?: string;
  description?: string;
  actual?: string;
  expected?: string;
  params?: { odcsPath: string; odcsRuleId?: string };
};

export function schemaAssertion(errors: number): LineageAssertion {
  return {
    assertion: 'schema', name: 'odcs.schema', success: errors === 0,
    status: errors === 0 ? 'pass' : 'fail', severity: 'error', actual: String(errors), expected: '0',
  };
}

function status(result: QualityResult): LineageAssertion['status'] {
  switch (result.issue?.code) {
    case undefined: return 'pass';
    case 'quality.failed': return 'fail';
    case 'quality.skipped': return 'skip';
    default: return 'error';
  }
}

export function lineageAssertion(
  rule: DataQuality, path: string, result: QualityResult, column?: string,
): LineageAssertion {
  const state = status(result);
  const expected = rule.type === 'custom' ? 'true' : expectation(rule);
  return {
    assertion: rule.type === 'custom' || rule.type === 'sql' ? rule.type : rule.metric ?? 'quality',
    name: rule.id || rule.name || path,
    params: { odcsPath: path, ...(rule.id && { odcsRuleId: rule.id }) },
    success: state === 'pass', status: state,
    severity: rule.severity === 'warning' || rule.severity === 'info' ? 'warn' : 'error',
    ...(column !== undefined && { column }),
    ...(result.value !== undefined && { actual: String(result.value) + (typeof result.value === 'number' && rule.unit === 'percent' ? '%' : '') }),
    ...(expected && { expected }),
  };
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Verify external checks against the same physical fields used by OpenLineage. */
export function suppliedAssertions(
  checks: readonly LineageAssertion[], fields: readonly string[],
): LineageAssertion[] {
  if (!Array.isArray(checks)) {
    throw new TypeError('Expected an array of quality assertions');
  }
  const columns = new Set(fields);
  return checks.map(check => {
    if (!check || !text(check.name) || !text(check.assertion)) {
      throw new TypeError('Expected an assertion and a test case name');
    }
    const { assertion, name, column, severity, success, status, actual, expected, description, params } = check;
    if (column !== undefined && !columns.has(column)) {
      throw new TypeError('Unknown quality column ' + column);
    }
    if (!['pass', 'fail', 'error', 'skip'].includes(status) || success !== (status === 'pass') ||
      !['error', 'warn'].includes(severity)) {
      throw new TypeError('Invalid quality assertion outcome for ' + name);
    }
    if ([actual, expected, description].some(value => value !== undefined && typeof value !== 'string') ||
      (params !== undefined && (!text(params?.odcsPath) ||
        (params.odcsRuleId !== undefined && !text(params.odcsRuleId))))) {
      throw new TypeError('Expected textual quality evidence for ' + name);
    }
    return {
      assertion, name, success, status, severity,
      ...(column !== undefined && { column }),
      ...(actual !== undefined && { actual }),
      ...(expected !== undefined && { expected }),
      ...(description !== undefined && { description }),
      ...(params && { params: { odcsPath: params.odcsPath, ...(params.odcsRuleId && { odcsRuleId: params.odcsRuleId }) } }),
    };
  });
}

// Case names are scoped to a dataset or one physical root column. An ODCS rule ID
// can be unique in a nested property yet appear twice under the same root.
export function assignCaseNames(assertions: LineageAssertion[], supplied: readonly LineageAssertion[]) {
  const key = (check: LineageAssertion) => JSON.stringify([check.column, check.name]);
  const groups = new Map<string, LineageAssertion[]>();
  for (const check of assertions) {
    const id = key(check);
    const group = groups.get(id);
    if (group) {
      group.push(check);
    } else {
      groups.set(id, [check]);
    }
  }
  const used = new Set(groups.keys());
  for (const group of groups.values()) {
    if (group.length === 1) {
      continue;
    }
    const ids = group.filter(c => c.params?.odcsRuleId);
    const keep = group.find(c => !c.params) ?? (ids.length === 1 ? ids[0] : undefined);
    for (const check of group) {
      if (!check.params || check === keep) {
        continue;
      }
      check.name = check.params.odcsPath;
      let suffix = 0;
      while (used.has(key(check))) {
        check.name = check.params.odcsPath + '#' + ++suffix;
      }
      used.add(key(check));
    }
  }
  // Appending a verification run must keep the existing ODCS case identities.
  if (supplied.length) {
    const assigned = new Set(assertions.map(key));
    for (const check of supplied) {
      const id = key(check);
      if (assigned.has(id)) {
        throw new TypeError('Duplicate quality case ' + id);
      }
      assigned.add(id);
      assertions.push(check);
    }
  }
}

// The evaluator can inspect or annotate its own metadata. Copy the ODCS tree
// once per run and keep the object, field and rule references consistent.
export function lineageEvaluator(evaluate: QualityEvaluator): QualityEvaluator {
  const copies = new WeakMap<object, object>();
  function view<T>(value: T): T {
    if (!value || typeof value !== 'object') {
      return value;
    }
    const cached = copies.get(value);
    if (cached) {
      return cached as T;
    }
    const result = Array.isArray(value) ? value.map(view) :
      Object.fromEntries(Object.entries(value).map(([key, child]) => [key, view(child)]));
    copies.set(value, result);
    return result as T;
  }
  return context => evaluate({
    ...context, object: view(context.object), field: view(context.field), rule: view(context.rule),
  });
}
