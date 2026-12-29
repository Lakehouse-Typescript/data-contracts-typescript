// Run after npm run build alongside iceberg-typescript or with its package installed.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContract } from '../dist/core.js';
import { checkIceberg, fromIceberg, toIceberg, toIcebergTable } from '../dist/iceberg/index.js';

const local = new URL('../../iceberg-typescript/dist/entrypoints/table.js', import.meta.url);
const { LocalTable } = await import(existsSync(local) ? local.href : 'iceberg-typescript/table');
const directory = await mkdtemp(join(tmpdir(), 'odcs-iceberg-'));
try {
  const contract = createContract([{ name: 'orders', properties: [
    { name: 'id', logicalType: 'integer', primaryKey: true },
    { name: 'region', logicalType: 'string', partitioned: true },
    { name: 'lines', logicalType: 'array', items: { logicalType: 'object', properties: [
      { name: 'sku', logicalType: 'string', required: true },
      { name: 'quantity', logicalType: 'integer', required: true },
    ] } },
    { name: 'attributes', logicalType: 'map', map: { key: { logicalType: 'string' }, value: { logicalType: 'string' } } },
  ] }]);
  const { schema, partitionSpec } = toIcebergTable(contract);
  const table = await LocalTable.create(directory, schema, { partitionSpec });
  const row = {
    id: 42, region: 'EU', lines: [{ sku: 'pencil', quantity: 2 }, null],
    attributes: new Map([['color', 'blue']]),
  };
  const written = await table.append([row]);
  assert.deepEqual(await Array.fromAsync(written.scan()), [row]);
  assert.deepEqual(checkIceberg(contract, written.metadata), []);
  const imported = fromIceberg(written.metadata, { object: 'orders' });
  assert.deepEqual(toIcebergTable(imported), { name: 'orders', schema, partitionSpec });
  imported.schema[0].properties.unshift({ name: 'note', logicalType: 'string' });
  const next = toIceberg(imported, { previous: written.metadata, schemaId: 1 });
  const evolved = await written.updateSchema(next);
  assert.deepEqual(checkIceberg(imported, evolved.metadata), []);
  assert.deepEqual(checkIceberg(contract, evolved.metadata).map(d => d.code), ['iceberg.extra']);
  assert.deepEqual(await Array.fromAsync(evolved.scan()), [{ ...row, note: null }]);
  console.log('Iceberg wrote and read nested data, imported metadata, evolved the schema and detected drift.');
} finally {
  await rm(directory, { recursive: true, force: true });
}
