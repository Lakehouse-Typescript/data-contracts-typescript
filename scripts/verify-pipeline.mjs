// Run locally after npm run build with the sibling projects built or installed.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify } from 'yaml';
import {
  checkDbt, checkIceberg, checkKafka, encodeKafkaMessage, parseContract, prepareContract,
  registerKafka, toDbt, toIcebergTable, toKafka, validateRows,
} from '../dist/index.js';

function entry(name, file = 'index', subpath = name + '/' + file) {
  const local = new URL(`../../${name}/dist/${file}.js`, import.meta.url);
  return existsSync(local) ? local.href : import.meta.resolve(subpath);
}
const { createKafkaTestBroker } = await import(entry('kafka-platform', 'testing/index', 'kafka-platform/testing'));
const { SchemaRegistryHttpServer, SchemaRegistryService, InMemoryRegistryStore } = await import(entry('schema-registry-kafka', 'server'));
const { SchemaRegistryClient } = await import(entry('schema-registry-kafka', 'client'));
const { SchemaRegistrySerde } = await import(entry('schema-registry-kafka', 'serde'));
const { LocalTable } = await import(entry('iceberg-typescript', 'entrypoints/table', 'iceberg-typescript/table'));
const dbt = entry('dbt-typescript', 'index', 'dbt-typescript');
const { DbtRunner } = await import(dbt);
const { DuckDBInstance } = createRequire(dbt)('@duckdb/node-api');

const example = name => readFile(new URL('../examples/' + name, import.meta.url), 'utf8');
const expected = JSON.parse(await example('orders.json'));
const source = parseContract(await example('orders.odcs.yaml'));
const byId = (a, b) => a.order_id - b.order_id;

async function throughKafka() {
  const store = new InMemoryRegistryStore();
  const server = new SchemaRegistryHttpServer({ service: new SchemaRegistryService({ store }) });
  const broker = await createKafkaTestBroker({ brokerOptions: { offsetsTopicPartitions: 1 } });
  try {
    await server.listen(0);
    const registry = new SchemaRegistryClient({ baseUrl: 'http://127.0.0.1:' + server.server.address().port });
    const serde = new SchemaRegistrySerde(registry);
    const contract = prepareContract(source, { KAFKA_HOST: broker.brokers.join(',') });
    const schema = toKafka(contract);
    const { topic } = schema;
    assert.deepEqual(schema.brokers, broker.brokers);
    const ids = await registerKafka(registry, schema);
    const latest = subject => registry.getVersion(subject.subject, 'latest');
    assert.deepEqual(checkKafka(contract, { topic, key: await latest(schema.key), value: await latest(schema.value) }), []);
    const client = broker.client();
    const messages = await Promise.all(expected.map(row => encodeKafkaMessage(serde, schema, row)));
    await client.send({ topic, messages });
    const consumer = client.consumer({ groupId: 'orders-pipeline', autoOffsetReset: 'earliest' });
    const rows = [];
    try {
      await consumer.subscribe([topic]);
      const deadline = Date.now() + 30_000;
      while (rows.length < expected.length && Date.now() < deadline) {
        for (const record of await consumer.poll()) {
          const key = await serde.decode(record.key);
          const value = await serde.decode(record.value);
          assert.equal(key.schemaId, ids.key);
          assert.equal(value.schemaId, ids.value);
          assert.deepEqual(key.value, { order_id: value.value.order_id });
          rows.push(value.value);
        }
      }
      assert.deepEqual(rows.toSorted(byId), expected);
      assert.deepEqual(validateRows(contract, rows, { closed: true }), []);
      await consumer.commit();
      return { contract, rows };
    } finally {
      await consumer.close();
    }
  } finally {
    await Promise.all([broker.close(), store.close(), server.server.listening && server.close()]);
  }
}

const { contract, rows } = await throughKafka();
const dir = await mkdtemp(join(tmpdir(), 'odcs-pipeline-'));
try {
  const { schema, partitionSpec } = toIcebergTable(contract);
  const table = await LocalTable.create(join(dir, 'iceberg'), schema, { partitionSpec });
  const written = await table.append(rows);
  assert.deepEqual(checkIceberg(contract, written.metadata), []);
  const scanned = await Array.fromAsync(written.scan());
  assert.deepEqual(scanned.toSorted(byId), expected);

  await mkdir(join(dir, 'models'));
  const write = (path, data) => writeFile(join(dir, path), data);
  await write('scanned.json', JSON.stringify(scanned));
  await write('dbt_project.yml', stringify({
    name: 'sales', version: '1.0.0', 'config-version': 2, profile: 'sales',
    models: { sales: { '+materialized': 'table' } },
  }));
  await write('profiles.yml', stringify({
    sales: { target: 'dev', outputs: { dev: { type: 'duckdb', path: './sales.duckdb', schema: 'main' } } },
  }));
  const properties = toDbt(contract);
  await write('models/schema.yml', stringify(properties));
  const columns = properties.models[0].columns.map(c => `'${c.name}': '${c.data_type}'`).join(', ');
  const path = join(dir, 'scanned.json').replaceAll("'", "''");
  await write('models/orders.sql', `select * from read_json('${path}', columns = {${columns}})`);
  const run = await new DbtRunner().invoke(['build'], { projectDirectory: dir, profilesDirectory: dir });
  assert.equal(run.exitCode, 0, run.exception?.message ?? JSON.stringify(run.result));
  assert.equal(run.result.filter(r => r.status === 'pass').length, 6);
  const manifest = JSON.parse(await readFile(join(dir, 'target/manifest.json'), 'utf8'));
  assert.deepEqual(checkDbt(contract, manifest), []);

  const db = await DuckDBInstance.create(join(dir, 'sales.duckdb'));
  try {
    const connection = await db.connect();
    try {
      const result = await connection.runAndReadAll('select * from main.orders order by order_id');
      assert.deepEqual(result.getRowObjects(), expected);
    } finally {
      connection.closeSync();
    }
  } finally {
    db.closeSync();
  }
  console.log('Verified both orders through Kafka, Schema Registry, ODCS row checks, Iceberg and dbt on DuckDB.');
} finally {
  await rm(dir, { recursive: true, force: true });
}
