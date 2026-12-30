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

test('standalone --version identifies the CLI and import keeps the contract version', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(run(['--version']).trim(), manifest.version);
  const schema = run(['generate', 'iceberg', contract]);
  const imported = parseContract(run(['import', 'iceberg', '-', '--version', '2.3.4'], schema));
  assert.equal(imported.version, '2.3.4');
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

test('the CLI accepts neighboring 64-bit JSON keys and reports true duplicates', () => {
  const args = ['test', contract, '-', '--closed', '--json'];
  const row = (id: string) => '{"order_id":' + id + ',"region":"eu","status":"paid","total_cents":1}';
  const a = row('9007199254740992'), b = row('9007199254740993');
  assert.deepEqual(JSON.parse(run(args, '[' + a + ',' + b + ']')), { valid: true, diagnostics: [] });
  const { diagnostics } = JSON.parse(run(args, '[' + a + ',' + b + ',' + b + ']', 1));
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].path, '/rows/2');
  assert.equal(diagnostics[0].code, 'primaryKey');
});

test('the CLI projects the same stable IDs to Arrow and Parquet', () => {
  const previous = JSON.parse(run(['generate', 'iceberg', contract]));
  previous.fields[0].id = 73;
  previous['identifier-field-ids'] = [73];
  const project = (target: string) => JSON.parse(run([
    'generate', target, contract, '--previous', '-', '--object', 'orders',
  ], JSON.stringify(previous)));
  const arrow = project('arrow');
  const parquet = project('parquet');
  assert.equal(arrow.metadata.contract, 'sales-orders');
  assert.equal(arrow.fields[0].metadata['PARQUET:field_id'], '73');
  assert.equal(parquet[0].id, 73);
  assert.equal(parquet[0].name, 'order_id');
  run(['generate', 'arrow', contract, '--table'], undefined, 2);
  run(['check', 'parquet', contract, '-'], '{}', 2);
});
