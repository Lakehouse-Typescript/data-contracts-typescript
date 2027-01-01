# dbt model contracts

[Project overview](../README.md) · [Quick start](../README.md#try-the-orders-example) · [CLI](../README.md#use-the-cli)

Generate a dbt [properties file](https://docs.getdbt.com/reference/resource-configs/contract) for the SQL models in your project. This example uses dbt 1.10.5+ [data test arguments](https://docs.getdbt.com/reference/resource-properties/data-tests).

```ts
import { readFile, writeFile } from 'node:fs/promises';
import { stringify } from 'yaml';
import { parseContract, toDbt, fromDbt, checkDbt } from 'data-contracts-typescript';

const contract = parseContract(await readFile('orders.odcs.yaml', 'utf8'));
const properties = toDbt(contract);
await writeFile('models/orders.yml', stringify(properties));

const existing = await readFile('models/orders.yml', 'utf8');
const imported = fromDbt(existing, { id: 'sales', version: '1.0.0' });
console.log(imported.schema?.map(model => model.name));
console.log(checkDbt(contract, existing)); // []
```

Run `dbt build` in the project. Each model needs a matching SQL file. Use `{ object: 'orders' }` as the last argument of `toDbt` or `checkDbt` to select one object by name, physical name or ID.

## Mapping

| ODCS | dbt |
| --- | --- |
| Schema object and its properties | Model with an enforced contract and typed columns |
| `physicalName`, falling back to `name` | Model and column identifiers, such as `order_id` |
| Descriptions, tags, stable IDs, logical names and classifications | Descriptions, `config.tags` and `config.meta.odcs` |
| Required or primary key | `not_null` constraint and data test |
| Primary key | Ordered model constraint and a `unique` test for single-column keys |
| Unique property | `unique` constraint and data test |
| Enum | `accepted_values` test with native numeric and boolean literals |
| Local foreign key | `relationships` test for one column or a model constraint for a composite key |
| Zero-tolerance library checks for `nullValues`, `duplicateValues` or `invalidValues` with `validValues` | `not_null`, `unique` or `accepted_values` test |

Set `physicalType` for warehouse-specific types such as `decimal(18,2)`. Logical defaults use DuckDB types including `integer`, `double`, `varchar` and `timestamptz`. Nested objects, arrays, maps and vectors use structs, lists, maps and fixed-size arrays. Use identifiers made of letters, digits and underscores, starting with a letter or underscore. Descriptions and values are literal text. Database [constraint enforcement](https://docs.getdbt.com/reference/resource-properties/constraints) varies by adapter and materialization.

Use trusted contracts and review the generated YAML before running dbt. dbt renders Jinja and runs SQL in the warehouse. The generator checks template delimiters throughout the document and restricts string enums to literals that the [default dbt macro](https://github.com/dbt-labs/dbt-adapters/blob/main/dbt-adapters/src/dbt/include/global_project/macros/generic_test_sql/accepted_values.sql) can quote safely. For values containing apostrophes or backslashes, use a custom dbt test with warehouse-specific escaping.

## Compare a running project

Pass a parsed object, YAML or JSON to `fromDbt` and `checkDbt`. Both read model properties and the `target/manifest.json` created by dbt. Import recognizes `tests`, `data_tests`, column and model constraints, and relationships between models in the input. Custom SQL types carry through in `physicalType`.

`checkDbt` compares the contracted models by physical name, checks enforcement, column sets, data types, constraints and built-in tests, and returns diagnostics for each difference. Additional project models, formatting, column order and descriptions are free to change. Use `dbt build` to check actual query results and row values.

Run `npm run build && node scripts/verify-dbt.mjs` locally with `dbt-typescript` and `@duckdb/node-api` to exercise two models, seven checks, manifest import and an invalid order status. The script also works with a built sibling checkout of `dbt-typescript`.
