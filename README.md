# Data Contracts TypeScript - Validate Kafka, dbt and Apache Iceberg schemas

Use one [Open Data Contract Standard](https://bitol-io.github.io/open-data-contract-standard/latest/) document to describe a Kafka event, enforce a dbt model and define an Apache Iceberg table. Validate the contract, check a batch of records, or compare an existing schema with the contract.

Node.js 22.15+ · ESM · [Quick start](#try-the-orders-example) · [Install from source](#install-from-source) · [CLI](#use-the-cli) · [Contract guide](docs/contracts.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE) · [Notice](NOTICE)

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

console.log(kafka.value.subject, dbt.models[0]?.name, table.partitionSpec);
const issues = validateRows(contract, [
  { order_id: 103, region: 'eu', status: 'shipped', total_cents: 2200 },
]);
const [issue] = issues;
if (issue) console.log(issue.path, issue.code); // /rows/0/status enum
```

| Target | Generate | Import | Check drift |
| --- | --- | --- | --- |
| [Kafka](docs/kafka.md) | `toKafka` creates Avro or JSON Schema key and value subjects | `fromKafka` reads inline schemas and registry versions | `checkKafka` compares schemas. `checkKafkaCompatibility` applies registry policy. |
| [dbt](docs/dbt.md) | `toDbt` creates version 2 properties with model contracts and tests | `fromDbt` reads properties and manifests | `checkDbt` checks columns, enforcement, constraints and tests |
| [Iceberg](docs/iceberg.md) | `toIceberg` creates schema JSON. `toIcebergTable` adds partitions and catalog details. | `fromIceberg` reads schemas, metadata and REST load responses | `checkIceberg` compares nested fields, types, IDs and partitions |

Use the root import or the `/core`, `/kafka`, `/dbt` and `/iceberg` entry points. Each importer creates a v3.2.0 contract with the metadata represented by the native input. Keep the original ODCS document for ownership, SLAs, descriptions and quality rules that span systems.

## Send quality results to OpenLineage

Use `toOpenLineage` to validate physical rows and describe the input to a run in one pass. With the [orders example](examples/orders.odcs.yaml) and the [OpenLineage package](https://github.com/Lakehouse-Typescript/openlineage-typescript), publish the observed row count and rule results for the dataset snapshot you read.

```ts
import { readFileSync } from 'node:fs';
import { parseContract, toOpenLineage } from 'data-contracts-typescript';
import { createDatasetLineage } from 'openlineage';

const contract = parseContract(readFileSync('examples/orders.odcs.yaml', 'utf8'));
const rows = JSON.parse(readFileSync('examples/orders.json', 'utf8'));
const { input, diagnostics } = toOpenLineage(contract, rows, {
  namespace: 'warehouse.sales',
  version: '9007199254740993',
  closed: true,
});
const datasets = createDatasetLineage({
  producer: 'https://example.org/orders',
  inputs: { orders: input },
  outputs: [],
});
console.log(datasets.inputs[0]?.inputFacets, diagnostics);
```

The `version` option is the dataset version as text. The contract keeps its own version. The first assertion, `odcs.schema`, counts structural diagnostics. The remaining assertions cover executable rules with `pass`, `fail`, `error` or `skip` status. Use `evaluate` for SQL and custom rules. Queries, input rows and evaluator error messages stay local. The returned diagnostics use the same paths as `validateRows`.

Each column check names the top-level physical field. `params.odcsPath` identifies the rule in the contract, including nested items. Set an explicit rule ID for stable naming across revisions. Rules that share a name within one column or dataset use their contract paths to keep outcomes distinct.

### Include Deequ checks

For a verification run on the same rows, supply the assertions in the export options.

```ts
const { input } = toOpenLineage(contract, rows, {
  namespace: 'warehouse.sales',
  version: '9007199254740993',
  assertions: verification.openLineageAssertions(),
});
```

The first assertions describe the contract. The supplied checks follow in their original order with their individual outcomes, descriptions and text measurements. Give each check a distinct name within its table or physical column. The exporter validates column names and preserves the contract's existing test case names.

## Use the CLI

The installed command is `odcs`. In a checkout, run `npm run build` and use `node dist/cli.js`. Run `node dist/cli.js --help` to list the supported targets.

Use `node dist/cli.js --version` on its own for the CLI build. In `odcs import iceberg orders.iceberg.json --version 2.0.0`, the value sets the imported contract’s version. The [catalog example](https://github.com/Lakehouse-Typescript/openmetadata-typescript) follows a quality result into a downstream report.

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

## Install from source

### Run the local CLI

After `npm install` and `npm run build` in the repository root, use these commands to see the options and version for `odcs`.

```sh
npm run --silent cli -- --help
npm run --silent cli -- --version
```

### Test the npm archive

Pack the checkout and install the archive in a temporary project. The final command prints the version of `odcs` from that project.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/odcs" --version
```
