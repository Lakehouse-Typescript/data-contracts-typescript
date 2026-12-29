// Run after npm run build with dbt-typescript and @duckdb/node-api available.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { checkDbt, fromDbt, toDbt } from '../dist/dbt/index.js';

const local = new URL('../../dbt-typescript/dist/index.js', import.meta.url);
const { DbtRunner } = await import(existsSync(local) ? local.href : 'dbt-typescript');
const dir = await mkdtemp(join(tmpdir(), 'odcs-dbt-'));

try {
  await mkdir(join(dir, 'models'));
  const write = (path, text) => writeFile(join(dir, path), text);
  await write('dbt_project.yml', stringify({
    name: 'orders_demo', version: '1.0.0', 'config-version': 2, profile: 'orders_demo',
    models: { orders_demo: { '+materialized': 'table' } },
  }));
  await write('profiles.yml', stringify({
    orders_demo: { target: 'dev', outputs: { dev: { type: 'duckdb', path: './db.duckdb', schema: 'main' } } },
  }));
  const contract = {
    apiVersion: 'v3.2.0', kind: 'DataContract', id: 'sales', version: '1.0.0', status: 'active',
    schema: [
      { name: 'customers', properties: [{ name: 'id', primaryKey: true, logicalType: 'integer' }] },
      { name: 'orders', properties: [
        { name: 'id', logicalType: 'integer', primaryKey: true },
        { name: 'customer_id', logicalType: 'integer', relationships: [{ to: 'customers.id' }] },
        { name: 'status', logicalType: 'string', required: true, enum: [{ value: 'paid' }, { value: 'open' }] },
        { name: 'amount', logicalType: 'number', physicalType: 'decimal(12,2)' },
      ] },
    ],
  };
  await write('models/schema.yml', stringify(toDbt(contract)));
  await write('models/customers.sql', 'select 7 as id');
  const orders = status => `select 1 as id, 7 as customer_id, '${status}' as status, 2.50::decimal(12,2) as amount`;
  await write('models/orders.sql', orders('open'));
  const runner = new DbtRunner();
  const build = () => runner.invoke(['build'], { projectDirectory: dir, profilesDirectory: dir });
  const result = await build();
  assert.equal(result.exitCode, 0, result.exception?.message ?? JSON.stringify(result.result));
  assert.equal(result.result.filter(item => item.status === 'pass').length, 7);
  const manifest = JSON.parse(await readFile(join(dir, 'target/manifest.json'), 'utf8'));
  assert.deepEqual(checkDbt(contract, manifest), []);
  assert.equal(fromDbt(manifest).schema.length, 2);
  await write('models/orders.sql', orders('unknown'));
  const failed = await build();
  assert.ok(failed.result.some(item => item.unique_id.includes('accepted_values') && item.status === 'fail'));
  console.log('dbt built two models, passed seven tests and caught a changed status.');
} finally {
  await rm(dir, { recursive: true, force: true });
}
