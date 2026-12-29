import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseContract, type Diagnostic } from '../src/index.ts';

const contract = fileURLToPath(new URL('../examples/orders.odcs.yaml', import.meta.url));
const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

function run(args: string[], input?: string, expected = 0) {
  const result = spawnSync(process.execPath, ['--experimental-strip-types', cli, ...args], {
    encoding: 'utf8', input, timeout: 15_000,
  });
  assert.equal(result.status, expected, args.join(' ') + '\n' + (result.error ?? result.stderr + result.stdout));
  return result.stdout;
}

test('the CLI accepts YAML or JSON on stdin, reports errors and rejects mismatched options', () => {
  const text = readFileSync(contract, 'utf8');
  assert.equal(run(['validate', '-'], text), 'OK\n');
  const invalid = JSON.parse(run(['validate', '-', '--json'], '{}', 1));
  assert.equal(invalid.valid, false);
  assert.equal(invalid.diagnostics.length, 4);
  const bad = JSON.parse(run(['test', contract, '-', '--json'], '[{"status":"bad"}]', 1));
  assert.ok(bad.diagnostics.some((d: Diagnostic) => d.path === '/rows/0/status'));
  assert.match(run(['--help']), /odcs generate/);
  run(['generate', 'dbt', contract, '--format', 'avro'], undefined, 2);
  run(['generate', 'unknown', contract], undefined, 2);
});

for (const target of ['dbt', 'iceberg', 'kafka']) {
  test(`the CLI generates, imports, checks and detects changes to ${target}`, () => {
    const extra = target === 'iceberg' ? ['--table'] : target === 'kafka' ? ['--format', 'json'] : [];
    const content = run(['generate', target, contract, ...extra]);
    const imported = parseContract(run(['import', target, '-', '--id', 'imported'], content));
    assert.equal(imported.id, 'imported');
    assert.equal(imported.schema?.[0].properties?.length, 4);
    const args = ['check', target, contract, '-', '--json', ...(target === 'kafka' ? extra : [])];
    assert.deepEqual(JSON.parse(run(args, content)), { valid: true, diagnostics: [] });
    const changed = content.replaceAll('total_cents', 'total_euros');
    const drift = JSON.parse(run(args, changed, 1));
    assert.ok(drift.diagnostics.some((d: Diagnostic) => d.code.startsWith(target + '.')));
  });
}
