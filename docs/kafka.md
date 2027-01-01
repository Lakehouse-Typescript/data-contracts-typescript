# Kafka topics and Schema Registry

[Project overview](../README.md) · [Quick start](../README.md#try-the-orders-example) · [CLI](../README.md#use-the-cli)

Generate Avro or JSON Schema from one ODCS object. The [ODCS Kafka example](https://github.com/bitol-io/open-data-contract-standard/blob/v3.2.0/docs/examples/schema/kafka-schema.odcs.yaml) uses `physicalType: topic`, a topic name in `physicalName` and a Kafka server with `host` and `format`. The adapter also accepts objects shared with dbt and Iceberg.

```ts
import { createContract, toKafka, fromKafka, checkKafka } from 'data-contracts-typescript';

const contract = createContract([{
  name: 'Order',
  physicalName: 'orders.v1',
  properties: [
    { name: 'id', logicalType: 'string', primaryKey: true },
    { name: 'quantity', logicalType: 'integer', required: true },
  ],
}]);

const artifact = toKafka(contract);
console.log(artifact.key?.subject, artifact.value.subject); // orders.v1-key orders.v1-value
console.log(JSON.parse(artifact.value.schema).fields);
const imported = fromKafka(artifact, { id: 'orders' });
console.log(checkKafka(imported, artifact)); // []
```

Select an object by name, physical name or ID with `{ object: 'Order' }`. Select a Kafka server with `{ server: 'prod' }`. A comma-separated host list becomes `artifact.brokers`. Override the topic or format with `{ topic: 'orders.v2', format: 'json' }`. The defaults use the object's physical name, then its logical name, and the server's format, then Avro.

## Wire format

This package uses [TopicNameStrategy](https://docs.confluent.io/platform/current/schema-registry/fundamentals/serdes-develop/index.html#how-the-naming-strategies-work). Primary keys in `primaryKeyPosition` order form a record under `<topic>-key`. A keyless contract produces a null Kafka key. The value under `<topic>-value` contains every field, including keys. Use physical field names in rows.

| ODCS | Avro | JSON Schema |
| --- | --- | --- |
| Required field or primary key | Concrete type | Required, non-null |
| Optional field | Nullable union with a null default | Optional, nullable |
| Object, array, string-keyed map | Record, array, map | Object, array, typed additional properties |
| Integer, number | Int, double by default. Use `i64` for long and `f32` for float | Integer, number with numeric constraints |
| Date, time, timestamp | Days since epoch, microseconds since midnight, epoch microseconds | ISO strings with date, time or date-time formats |
| String enum with Avro symbols | Named enum | String with an enum constraint |
| Vector | Numeric array with ODCS metadata | Numeric array with fixed length and element bounds |

An object's `logicalTypeOptions.required` specifies presence. A listed nullable field keeps its null branch and gets an explicit presence requirement in JSON Schema. In Avro its field definition omits the default. Use `timezone: false` for a local Avro timestamp. For Avro decimals, set `physicalType` to a type such as `decimal(12,2)` and provide the signed unscaled value as big-endian bytes. Use `validateRows` on logical values before encoding for rules beyond the wire schema, including numeric Avro enums and vector dimensions.

## Register and send

The following continues the example with `schema-registry-kafka` and `kafka-platform`. Supply your registry URL and broker address through the environment. `registerKafka` writes the key and value subjects in order. Each registration is independent. The serializer also registers schemas on demand.

```ts
import { registerKafka, checkKafkaCompatibility, encodeKafkaMessage } from 'data-contracts-typescript';
import { SchemaRegistryClient } from 'schema-registry-kafka/client';
import { SchemaRegistrySerde } from 'schema-registry-kafka/serde';
import { KafkaClient } from 'kafka-platform/client';

const client = new SchemaRegistryClient({ baseUrl: process.env.REGISTRY_URL! });
const ids = await registerKafka(client, artifact);
const serde = new SchemaRegistrySerde(client);
const kafka = new KafkaClient({ brokers: [process.env.KAFKA_BROKER!] });
try {
  const message = await encodeKafkaMessage(serde, artifact, { id: 'A', quantity: 2 });
  await kafka.send({ topic: artifact.topic, messages: [message] });
  console.log(ids);
} finally {
  await kafka.disconnectAsync();
}

const next = toKafka(contract);
console.log(await checkKafkaCompatibility(client, next));
const latest = await client.getVersion(artifact.value.subject, 'latest');
console.log(checkKafka(contract, latest));
```

Use `checkKafkaCompatibility` before registering an update to apply the registry's compatibility policy. Use `checkKafka` to compare the actual schema with the contract. It reports differences by JSON Pointer and allows descriptive text to change.

## Import existing schemas

Pass `fromKafka` a generated artifact, a registry version, or a bare schema as an object or JSON text. Import both subjects with `fromKafka({ topic, key, value })`, using records with matching required key fields in the value. A single subject supplies only the value schema. The supported forms use inline Avro records, primitive types and nullable unions, or JSON Schema objects with concrete property types and optional null branches. Expand references and select a single record shape before import. Native details such as Avro namespaces and defaults, and JSON field presence, travel in ODCS custom properties prefixed with `kafka.`.

Run `npm run build && node scripts/verify-kafka.mjs` locally with both packages installed or built in adjacent checkouts. It publishes both formats to a temporary broker, consumes and decodes each record, and checks compatible and incompatible updates against an HTTP registry.
