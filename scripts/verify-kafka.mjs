// Run locally after npm run build with kafka-platform and schema-registry-kafka available.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { checkKafka, checkKafkaCompatibility, encodeKafkaMessage, fromKafka, registerKafka, toKafka } from '../dist/kafka/index.js';
import { createContract } from '../dist/core.js';

function load(packageName, entry, file = entry) {
  const local = new URL(`../../${packageName}/dist/${file}.js`, import.meta.url);
  return import(existsSync(local) ? local.href : `${packageName}/${entry}`);
}
const { createKafkaTestBroker } = await load('kafka-platform', 'testing', 'testing/index');
const { SchemaRegistryHttpServer, SchemaRegistryService, InMemoryRegistryStore } = await load('schema-registry-kafka', 'server');
const { SchemaRegistryClient } = await load('schema-registry-kafka', 'client');
const { SchemaRegistrySerde } = await load('schema-registry-kafka', 'serde');

const contract = createContract([{
  name: 'Order', properties: [
    { name: 'id', logicalType: 'string', primaryKey: true },
    { name: 'quantity', logicalType: 'integer', required: true },
    { name: 'amount', logicalType: 'number', logicalTypeOptions: { format: 'f32' } },
    { name: 'sequence', logicalType: 'integer', logicalTypeOptions: { format: 'i64' } },
    { name: 'status', logicalType: 'string', enum: [{ value: 'open' }, { value: 'closed' }] },
    { name: 'created', logicalType: 'timestamp' },
    { name: 'shipped', logicalType: 'date' },
    { name: 'lines', logicalType: 'array', items: { logicalType: 'object', properties: [
      { name: 'sku', logicalType: 'string', required: true }, { name: 'note', logicalType: 'string' },
    ] } },
    { name: 'labels', logicalType: 'map', map: { key: { logicalType: 'string' }, value: { logicalType: 'boolean' } } },
  ],
}]);

const store = new InMemoryRegistryStore();
const server = new SchemaRegistryHttpServer({ service: new SchemaRegistryService({ store }) });
const broker = await createKafkaTestBroker({ brokerOptions: { offsetsTopicPartitions: 1, transactionStateTopicPartitions: 1 } });
try {
  await server.listen(0);
  const registry = new SchemaRegistryClient({ baseUrl: 'http://127.0.0.1:' + server.server.address().port });
  const serde = new SchemaRegistrySerde(registry);
  const kafka = broker.client();
  for (const format of ['avro', 'json']) {
    const topic = 'orders.' + format;
    const artifact = toKafka(contract, { topic, format });
    const ids = await registerKafka(registry, artifact);
    assert.ok(ids.key > 0 && ids.value > 0 && ids.value !== ids.key);
    assert.deepEqual(await checkKafkaCompatibility(registry, artifact), []);
    const changed = structuredClone(contract);
    changed.schema[0].properties[1].logicalType = 'boolean';
    const incompatible = toKafka(changed, { topic, format });
    const issues = await checkKafkaCompatibility(registry, incompatible);
    assert.deepEqual(issues.map(issue => issue.path), ['/value']);
    const key = await registry.getVersion(artifact.key.subject, 'latest');
    const value = await registry.getVersion(artifact.value.subject, 'latest');
    assert.deepEqual(checkKafka(contract, { topic, key, value }, { topic, format }), []);
    assert.deepEqual(checkKafka(fromKafka({ topic, key, value }), artifact), []);
    const row = {
      id: 'order-1', quantity: 7, amount: 9.75, status: 'open',
      sequence: format === 'avro' ? 9007199254740993n : 123,
      created: format === 'avro' ? 1704067200000000n : '2024-01-01T00:00:00Z',
      shipped: format === 'avro' ? 19724 : '2024-01-02',
      lines: [{ sku: 'a', note: null }, null], labels: { vip: true, gift: null },
    };
    await assert.rejects(encodeKafkaMessage(serde, artifact, { ...row, quantity: '7' }));
    const message = await encodeKafkaMessage(serde, artifact, row);
    await kafka.send({ topic, messages: [message] });
    const consumer = kafka.consumer({ groupId: 'test-' + format, autoOffsetReset: 'earliest' });
    try {
      await consumer.subscribe([topic]);
      const deadline = Date.now() + 30_000;
      let record;
      while (!record && Date.now() < deadline) [record] = await consumer.poll();
      assert.ok(record, 'Expected a Kafka record for ' + topic);
      assert.deepEqual((await serde.decode(record.key)).value, { id: row.id });
      const decoded = await serde.decode(record.value);
      assert.equal(decoded.schemaId, ids.value);
      assert.deepEqual(decoded.value, row);
      await consumer.commit();
      console.log(topic + ' passed registration, compatibility, import, drift, encoding, send, poll and decode');
    } finally {
      await consumer.close();
    }
  }
} finally {
  await Promise.all([broker.close(), store.close(), ...(server.server.listening ? [server.close()] : [])]);
}
