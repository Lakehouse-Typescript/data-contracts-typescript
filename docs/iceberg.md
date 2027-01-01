# Apache Iceberg

[Project overview](../README.md) · [Quick start](../README.md#try-the-orders-example) · [CLI](../README.md#use-the-cli)

Use `toIceberg` for [Iceberg schema JSON](https://iceberg.apache.org/spec/#schemas-and-data-types). Use `toIcebergTable` to include the physical table name, partition spec and selected [ODCS catalog server](https://bitol-io.github.io/open-data-contract-standard/latest/infrastructure-servers/#apache-iceberg).

```ts
import { readFile } from 'node:fs/promises';
import { LocalTable } from 'iceberg-typescript/table';
import { parseContract, toIcebergTable, fromIceberg, checkIceberg } from 'data-contracts-typescript';

const contract = parseContract(await readFile('orders.odcs.yaml', 'utf8'));
const options = { object: 'orders' };
const { schema, partitionSpec } = toIcebergTable(contract, options);
const table = await LocalTable.create('./orders', schema, { partitionSpec });

const imported = fromIceberg(table.metadata, { object: 'orders', id: 'sales' });
console.log(imported.schema?.[0].properties);
console.log(checkIceberg(contract, table.metadata, options)); // []
```

Supply the object name, physical name or stable ID to choose among several objects. For multiple Iceberg servers, pass `server: 'prod'` to `toIcebergTable`. The returned server describes the catalog and namespace. Your catalog client manages connections and commits.

## Mapping

| ODCS | Iceberg |
| --- | --- |
| `physicalName` or `name`, `description` | Field name and doc string |
| `integer`, `number` | `int` and `double` by default, `long` for `i64` or `u32`, `float` for `f32`, `decimal(20, 0)` for `u64` |
| `string` | `string`, `uuid` or `binary` according to `logicalTypeOptions.format` |
| `boolean`, `date`, `time`, `timestamp` | `boolean`, `date`, local `time`, `timestamptz` by default or `timestamp` with `timezone: false` |
| `object`, `array`, `map` | Struct fields, list elements, required map keys and typed map values |
| `vector` | List of required numeric elements. ODCS carries the dimension constraint. |
| `primaryKey` | Identifier field IDs ordered by `primaryKeyPosition` |
| `partitioned: true` | Identity partition ordered by `partitionKeyPosition` |

Use `physicalType` for precise Iceberg types such as `decimal(18, 2)`, `fixed[16]` or `timestamp_ns`. Select the table format version appropriate for those types. Identifier fields must be required primitive fields under required structs. Use integers, decimals or strings for numeric or text identifiers. A primary key implies `required: true` when omitted. Iceberg identifiers describe row identity. Use data checks to enforce uniqueness.

For a day partition on a timestamp, set `partitioned: true` and add a custom property to the column.

```yaml
customProperties:
  - vendor: iceberg
    property: partitionTransform
    value: day
```

Supported transforms include `identity`, `year`, `month`, `day`, `hour`, `bucket[16]`, `truncate[10]` and `void` on compatible source types.

## Import and evolve

Pass a native schema, table descriptor, table metadata or REST load response to `fromIceberg` and `checkIceberg`. Metadata selects the current schema and default partition spec. Import stores field IDs, schema ID, last column ID, partition details and field defaults in ODCS custom properties with `vendor: iceberg`.

When changing the contract, retain each imported `fieldId` through renames. For contracts created by hand, use `toIceberg(contract, { previous: table.metadata, schemaId: 1 })` with the next schema ID. The generator reuses IDs by physical name within the parent and allocates fresh IDs above the last column ID, including retired columns. Your Iceberg client checks evolution rules when applying the schema.

`checkIceberg` compares physical names, types, nullability and identifiers recursively. It checks field IDs for imported or explicitly pinned fields and when supplied a previous schema. With a partition spec, it also checks source fields, names, order and transforms. Column order and documentation may change freely.

Run `npm run build && node scripts/verify-iceberg.mjs` with a built sibling checkout or an installed copy of `iceberg-typescript` to write, evolve and read a temporary partitioned table.
