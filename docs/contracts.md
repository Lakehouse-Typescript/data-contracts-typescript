# Contracts and data checks

[Project overview](../README.md) · [Quick start](../README.md#try-the-orders-example) · [CLI](../README.md#use-the-cli)

[Author and read ODCS](#author-and-read-odcs) · [Resolve references](#resolve-references) · [Supply variables](#supply-variables) · [Check records](#check-records) · [Share one schema across Arrow and Parquet](#share-one-schema-across-arrow-and-parquet) · [Apply quality rules](#apply-quality-rules)

## Author and read ODCS

The package includes the [ODCS v3.2.0 companion schema](https://github.com/bitol-io/open-data-contract-standard/blob/d0a71fdc6da6731b0418ed24abd187aaffb99057/schema/odcs-json-schema-v3.2.0.json) for offline validation. Editors can use `data-contracts-typescript/odcs.schema.json`. The same schema validates every API version listed in its `apiVersion` enumeration. `createContract` and the native importers write v3.2.0.

```ts
import {
  createContract, parseContract, stringifyContract, validateContract,
} from 'data-contracts-typescript/core';

const document = createContract([{
  name: 'orders',
  properties: [
    { name: 'id', logicalType: 'integer', primaryKey: true },
    { name: 'region', logicalType: 'string', partitioned: true },
  ],
}], { id: 'store-orders', version: '1.2.0' });

const yaml = stringifyContract(document);
const json = stringifyContract(parseContract(yaml), 'json');
console.log(validateContract(JSON.parse(json))); // []
```

- `parseContract(text)` reads one YAML or JSON document. `assertContract(value)` narrows a JavaScript value to `DataContract`. Both throw `ContractError` with a `diagnostics` array on failure.
- `validateContract(value)` checks parsed data and returns an array of diagnostics. Each entry includes a code, a message and a JSON Pointer path. An empty array means the contract passed.
- `stringifyContract` preserves data values including metadata, custom properties, context, pricing, service levels and variable tokens. It generates fresh formatting.
- Object and property names, sibling IDs, key positions, enum values and composite relationship lengths receive additional checks. When a schema has multiple objects, `selectObject(contract, selector)` accepts a unique logical name, physical name or stable ID.

## Resolve references

Use `resolveReference(contract, 'customers.address.city')` for name-based lookups or `resolveReference(contract, 'schema/customers_obj/properties/address_id/properties/city_id')` for stable IDs. Fully qualified references use IDs at every level.

For a self-contained document use `parseContract(text, { references: true })` or `odcs validate contract.yaml --references`. For an external reference such as `customers.yaml#/schema/customers_obj/properties/id_col` supply the referenced contract explicitly.

```ts
const issues = validateContract(orders, {
  references: true,
  external: { 'customers.yaml': customers },
});
```

The caller controls file and network access. Default validation checks the reference shape, which also supports contracts distributed independently.

## Supply variables

Use `prepareContract(contract, { KAFKA_HOST: 'broker:9092' })` to obtain a validated copy for a particular environment. The CLI reads the same values from a JSON object of strings with `--variables FILE`. The library reads only the values you supply. Keep the template for serialization and treat generated connection details as environment data.

```yaml
servers:
  - server: prod
    type: kafka
    host: ${KAFKA_HOST:-localhost:9092}
    format: avro
```

Generation and row checks apply inline defaults. A missing or empty value uses the text after `:-`. A required variable such as `${KAFKA_HOST}` produces a diagnostic when unset. The library validates URLs and dates again after substitution.

## Check records

`validateRows(contract, rows, { object, closed, evaluate })` accepts a batch of logical values keyed by physical column names. Use `closed: true` for an exact column set. Row errors include paths such as `/rows/1/items/0/sku`. Quality failures point to the rule in the contract.

Use `validateJsonRows(contract, text, options)` for a JSON array straight from a file or message. It reads whole integer tokens at their original precision for declared integer fields, including nested objects, arrays and map values. The `odcs test` command uses this same path. For example, the two keys in this batch stay distinct.

```ts
import { createContract, validateJsonRows } from 'data-contracts-typescript';

const events = createContract([{ name: 'events', properties: [
  { name: 'id', logicalType: 'integer', logicalTypeOptions: { format: 'i64' }, primaryKey: true },
] }]);
const text = '[{"id":9007199254740992},{"id":9007199254740993}]';
console.log(validateJsonRows(events, text)); // []
```

Integer enumerations and quality rules match equal safe numbers and `bigint` values. Time and timestamp bounds compare fractional seconds at the precision in the input, after applying the UTC offset.

| Field | Batch representation |
| --- | --- |
| Integer | Safe JavaScript integer or `bigint`. An explicit signed or unsigned format checks the width. |
| Number | Finite JavaScript number. Bounds and `multipleOf` apply to numeric logical values. |
| String | Text with optional Unicode length, JavaScript pattern and standard string format checks |
| Date, time, timestamp | ISO strings, including offsets when `timezone: true`. Convert custom date patterns to ISO before checking. |
| Object, array, map | Objects with physical names, arrays and either string-keyed objects or JavaScript `Map` values |
| Vector | Numeric array checked for dimensions, integral element ranges and optional unit norm |

Primary keys require values and form a unique tuple per batch. `unique` checks populated values. Optional fields allow nulls. `logicalTypeOptions.required` on an object governs presence, while a property's `required` flag governs nullability. Specify `logicalType` for value checks and `physicalType` for native type selection. Use logical values before converting to Avro bytes or Iceberg storage representations.

## Share one schema across Arrow and Parquet

Use the contract's physical names, types and nullability for both writers.
For an evolving table, pass the current Iceberg schema or table metadata as
`previous`. Metadata also retains the highest ID assigned to retired fields.

```ts
import { toArrow, toParquet } from 'data-contracts-typescript';
import { tableFromRows, tableToIPC } from 'arrow-typescript';
import { writeParquet } from 'parquet-typescript';

const options = { object: 'orders', previous: metadata };
const batch = tableFromRows(rows, toArrow(contract, options));
const ipc = tableToIPC(batch, 'file');
const parquet = writeParquet(toParquet(contract, options), rows);
```

Use values in each writer's native representation. For example, signed 64-bit
integers use `bigint`. Arrow fields carry `PARQUET:field_id`, and the schema
carries the contract ID and version. Parquet fields carry the same IDs,
including list elements and map keys and values. Set the Iceberg
`fieldId` custom property to carry an identity through a physical rename.

```sh
odcs generate arrow orders.odcs.yaml --previous metadata.json
odcs generate parquet orders.odcs.yaml --previous metadata.json
```

## Apply quality rules

The five built-in [ODCS metrics](https://bitol-io.github.io/open-data-contract-standard/latest/data-quality/) run in memory. Object rules receive the batch, and nested property rules receive the values from their containing objects.

| Metric | Meaning |
| --- | --- |
| `rowCount` | Count rows in the batch |
| `nullValues` | Count nulls and absent values |
| `missingValues` | Compare against `arguments.missingValues`, defaulting to null and the empty string |
| `invalidValues` | Count values outside `arguments.validValues` or failing `arguments.pattern`. A field enum can supply the list. |
| `duplicateValues` | Count occurrences after the first. For a composite key use `arguments.properties` with logical property names. |

Use `unit: percent` on count-based property checks for a percentage of sampled values, with zero for an empty sample. Every comparison on the same rule must pass. `mustBeBetween` uses open endpoints. For inclusive bounds combine `mustBeGreaterOrEqualTo` and `mustBeLessOrEqualTo`.

Text rules provide context. For SQL and custom rules, supply a synchronous `evaluate` callback that returns a number or boolean for SQL and a pass boolean for custom rules. The context includes `rule`, `object`, `field`, `values` and the SQL `query` with physical names substituted for `{object}` and `{property}`. Use a trusted contract and a query engine with the appropriate access controls. For asynchronous engines, precompute results and look them up by rule ID in the callback.

An absent result produces a `quality.skipped` warning. The CLI runs built-in checks and reports these warnings. By default failures have error severity. A rule may use `severity: warning` or `severity: info` for advisory results.
