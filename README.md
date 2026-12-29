# Data Contracts TypeScript

Use one [Open Data Contract Standard](https://bitol-io.github.io/open-data-contract-standard/latest/) document to describe a Kafka event, enforce a dbt model and define an Apache Iceberg table. Validate the contract, check a batch of records, or compare an existing schema with the contract.

Node.js 22.15+ · ESM · [Apache 2.0](LICENSE) · [Notice](NOTICE)

## Try the orders example

From a checkout, run the following commands.

```sh
npm ci
npm run demo
```

The demo reads [the contract](examples/orders.odcs.yaml) and [two orders](examples/orders.json), checks each row and generates all three schemas locally.

```text
Validated 2 orders against sales-orders v1.0.0
Kafka subjects  orders-key, orders-value
dbt model       orders (4 columns)
Iceberg table   orders partitioned by region
```

The order ID is a good place to start. ODCS calls the field `orderId` and gives it the physical name `order_id`. Marking it as a primary key puts it in the Kafka key record, generates dbt uniqueness and null checks and makes it an Iceberg identifier field.

## Use the library

Run this example from the package directory after `npm run build`. See [orders.mjs](examples/orders.mjs) for a complete script.

```ts
import { readFileSync } from 'node:fs';
import {
  parseContract, toKafka, toDbt, toIcebergTable, validateRows,
} from 'data-contracts-typescript';

const contract = parseContract(readFileSync('examples/orders.odcs.yaml', 'utf8'));
const kafka = toKafka(contract, { format: 'json' });
const dbt = toDbt(contract);
const table = toIcebergTable(contract);

console.log(kafka.value.subject, dbt.models[0].name, table.partitionSpec);
const issues = validateRows(contract, [
  { order_id: 103, region: 'eu', status: 'shipped', total_cents: 2200 },
]);
console.log(issues[0].path, issues[0].code); // /rows/0/status enum
```

| Target | Generate | Import | Check drift |
| --- | --- | --- | --- |
| [Kafka](docs/kafka.md) | `toKafka` creates Avro or JSON Schema key and value subjects | `fromKafka` reads inline schemas and registry versions | `checkKafka` compares schemas. `checkKafkaCompatibility` applies registry policy. |
| [dbt](docs/dbt.md) | `toDbt` creates version 2 properties with model contracts and tests | `fromDbt` reads properties and manifests | `checkDbt` checks columns, enforcement, constraints and tests |
| [Iceberg](docs/iceberg.md) | `toIceberg` creates schema JSON. `toIcebergTable` adds partitions and catalog details. | `fromIceberg` reads schemas, metadata and REST load responses | `checkIceberg` compares nested fields, types, IDs and partitions |

Use the root import or the `/core`, `/kafka`, `/dbt` and `/iceberg` entry points. Each importer creates a v3.2.0 contract with the metadata represented by the native input. Keep the original ODCS document for ownership, SLAs, descriptions and quality rules that span systems.

## Use the CLI

The installed command is `odcs`. In a checkout, run `npm run build` and use `node dist/cli.js`.

```sh
node dist/cli.js validate examples/orders.odcs.yaml
node dist/cli.js test examples/orders.odcs.yaml examples/orders.json --closed
node dist/cli.js generate kafka examples/orders.odcs.yaml > orders.kafka.json
node dist/cli.js generate dbt examples/orders.odcs.yaml > orders.yml
node dist/cli.js generate iceberg examples/orders.odcs.yaml --table > orders.iceberg.json
node dist/cli.js check kafka examples/orders.odcs.yaml orders.kafka.json --json
node dist/cli.js check dbt examples/orders.odcs.yaml orders.yml
node dist/cli.js check iceberg examples/orders.odcs.yaml orders.iceberg.json
node dist/cli.js import iceberg orders.iceberg.json --id sales-orders > imported.odcs.yaml
```

Use `--object` to select a schema object and `--server` to select a deployment. Use `-` for a single input from stdin. Validation and drift commands return exit code `0` for success, `1` for contract violations or drift and `2` for usage, input or projection errors. `--json` returns structured diagnostics. See `odcs --help` for more options.

Generation runs locally. Use `registerKafka` with your registry client to register subjects, add the dbt YAML to a project with matching SQL models, and pass the Iceberg schema and partition spec to your table client.

[Contract and data validation](docs/contracts.md) · [Development and end-to-end verification](docs/development.md)
