// Run `npm run demo` from the repository root.

import { readFile } from 'node:fs/promises';
import {
  checkDbt, checkIceberg, checkKafka, parseContract, toDbt, toIcebergTable, toKafka, validateRows,
} from 'data-contracts-typescript';

const load = name => readFile(new URL(name, import.meta.url), 'utf8');
const contract = parseContract(await load('orders.odcs.yaml'));
const rows = JSON.parse(await load('orders.json'));
const kafka = toKafka(contract);
const dbt = toDbt(contract);
const iceberg = toIcebergTable(contract);

const diagnostics = [
  ...validateRows(contract, rows, { closed: true }),
  ...checkKafka(contract, kafka),
  ...checkDbt(contract, dbt),
  ...checkIceberg(contract, iceberg),
];
if (diagnostics.length) {
  console.error(diagnostics);
  process.exitCode = 1;
} else {
  console.log(`Validated ${rows.length} orders against ${contract.id} v${contract.version}`);
  console.log(`Kafka subjects  ${kafka.key.subject}, ${kafka.value.subject}`);
  console.log(`dbt model       ${dbt.models[0].name} (${dbt.models[0].columns.length} columns)`);
  console.log(`Iceberg table   ${iceberg.name} partitioned by ${iceberg.partitionSpec.fields[0].name}`);
}
