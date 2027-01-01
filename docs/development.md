# Local verification

[Project overview](../README.md) · [Quick start](../README.md#try-the-orders-example) · [CLI](../README.md#use-the-cli)

Use Node.js 22.15 or newer and npm. From the root of the source checkout run the following commands.

```sh
npm ci
npm run typecheck
npm run lint
npm test
npm run demo
```

The test suite covers the public API, CLI piping and exit codes, imports, native schema comparisons and logical row validation. The demo builds the distribution and runs the packaged example.

## Reproduce the upstream validation suite

The package pins the published [Bitol source revision](https://github.com/bitol-io/open-data-contract-standard/tree/d0a71fdc6da6731b0418ed24abd187aaffb99057). This revision includes combined quality operators. Use a temporary checkout for the upstream fixtures.

```sh
upstream=$(mktemp -d)
git clone https://github.com/bitol-io/open-data-contract-standard.git "$upstream"
git -C "$upstream" checkout --detach d0a71fdc6da6731b0418ed24abd187aaffb99057
npm run verify:odcs -- "$upstream"
```

The script checks the schema byte for byte. It reads all 43 example documents, checks their data after YAML and JSON round trips and verifies rejection of all 44 invalid fixtures.

## Run the local integrations

Use built adjacent checkouts of `kafka-platform`, `schema-registry-kafka`, `iceberg-typescript` and `dbt-typescript`. Install `@duckdb/node-api` in the dbt checkout. The scripts can also load installed packages. These checks use temporary storage, loopback ports and local processes.

```sh
npm run verify:integration
```

- `verify-kafka.mjs` registers Avro and JSON subjects, tests compatibility and sends and reads nested messages.
- `verify-iceberg.mjs` writes a partitioned table and reads the original data under an evolved schema.
- `verify-dbt.mjs` builds two models, checks seven passing tests, then confirms that an out-of-contract status fails the generated test. The final dbt failure in this script is the expected result.
- `verify-pipeline.mjs` sends the two sample orders through Kafka and Schema Registry. It validates consumed rows, writes them to Iceberg and sends the scan output to a dbt DuckDB model via a temporary JSON file. It compares the manifest and final query results to the contract and source rows.

For just the end-to-end example run `npm run build && node scripts/verify-pipeline.mjs`.

## Use the package in another project

Run `npm pack` in the source directory. In another project run `npm install /path/to/data-contracts-typescript-0.1.0.tgz` and use `npx odcs --help`. The package includes compiled JavaScript, TypeScript declarations, the pinned schema, example data and adapter guides.
