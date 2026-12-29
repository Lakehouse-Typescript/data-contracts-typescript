import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { parseContract, stringifyContract, validateContract } from '../src/core.ts';

const root = process.argv[2];
assert.ok(root, 'Pass the path to the ODCS source checkout');
assert.deepEqual(
  readFileSync(join(root, 'schema/odcs-json-schema-v3.2.0.json')),
  readFileSync(new URL('../src/odcs.schema.json', import.meta.url)),
);

function fixtures(folder) {
  const base = join(root, folder);
  return readdirSync(base, { recursive: true }).filter(file => file.endsWith('.yaml'))
    .map(file => [file, readFileSync(join(base, file), 'utf8')]);
}

const examples = fixtures('docs/examples');
const invalid = fixtures('src/script/negative-tests');
assert.equal(examples.length, 43);
assert.equal(invalid.length, 44);
for (const [file, source] of examples) {
  try {
    const contract = parseContract(source);
    assert.deepEqual(contract, parse(source));
    for (const format of ['json', 'yaml']) {
      assert.deepEqual(parseContract(stringifyContract(contract, format)), contract);
    }
  } catch (error) {
    console.error(file, error.message);
    process.exitCode = 1;
  }
}
for (const [file, source] of invalid) {
  if (validateContract(parse(source)).length === 0) {
    console.error('Accepted invalid fixture', file);
    process.exitCode = 1;
  }
}
if (!process.exitCode) console.log(`Round-tripped ${examples.length} ODCS examples in both formats and rejected ${invalid.length} invalid contracts.`);
