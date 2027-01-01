#!/usr/bin/env node
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { stringify } from 'yaml';
import {
  checkDbt, checkIceberg, checkKafka, ContractError, fromDbt, fromIceberg, fromKafka,
  parseContract, prepareContract, stringifyContract, toDbt, toIceberg, toIcebergTable,
  toArrow, toKafka, toParquet, validateJsonRows, type Diagnostic,
} from './index.ts';

const help = `Usage:
  odcs validate CONTRACT [--references]
  odcs generate TARGET CONTRACT [--object NAME]
  odcs check TARGET CONTRACT ARTIFACT [--object NAME]
  odcs import TARGET ARTIFACT [--id ID] [--version VERSION] [--name NAME]
  odcs test CONTRACT ROWS.json [--object NAME] [--closed]

Targets
  kafka    Registry key and value schemas. Use --format avro|json or --topic NAME.
  arrow    Arrow schema with field IDs (generate).
  parquet  Parquet writer fields with nested IDs (generate).
  dbt      Model properties YAML. Import and check also accept manifest.json.
  iceberg  Iceberg schema JSON. Use --table for the partition spec and server.
           Use --previous FILE to retain field IDs during generation or checks.

Options
  --object NAME     Select a schema object or name a Kafka or Iceberg import
  --server NAME     Select a Kafka server or Iceberg table server
  --variables FILE  Supply variable values as a JSON object of strings
  --references      Resolve references within the contract
  --closed          Reject extra properties in row data
  --json            Write diagnostics, dbt properties or imported contracts as JSON
  -h, --help        Show this help
  --version         Print the installed version when used alone

Example:
  odcs validate examples/orders.odcs.yaml --json

Read one input from stdin with -. Output goes to stdout.
Exit codes are 0 for success, 1 for validation or drift, and 2 for input or usage errors.`;

function read(file: string): string {
  return readFileSync(file === '-' ? 0 : file, 'utf8');
}

function json(value: unknown) {
  console.log(JSON.stringify(value, null, 2));
}

function native(target: string, file: string): unknown {
  const text = read(file);
  return target === 'dbt' ? text : JSON.parse(text);
}

function variables(file: string): Record<string, string> {
  const data = JSON.parse(read(file));
  if (!data || typeof data !== 'object' || Array.isArray(data) || Object.values(data).some(v => typeof v !== 'string'))
    throw new Error('Expected a JSON object with string variable values');
  return data;
}

function report(issues: Diagnostic[], asJson: boolean) {
  const failed = issues.some(d => !d.severity || d.severity === 'error');
  if (failed) process.exitCode = 1;
  if (asJson) json({ valid: !failed, diagnostics: issues });
  else {
    for (const d of issues) console.error(`${d.severity ?? 'error'} ${d.path || '/'} [${d.code}] ${d.message}`);
    if (!failed) console.log('OK');
  }
}

function main() {
  if (process.argv.length === 3 && process.argv[2] === '--version') {
    const { version } = createRequire(import.meta.url)('../package.json') as { version: string };
    console.log(version);
    return;
  }
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' },
      references: { type: 'boolean' }, closed: { type: 'boolean' }, table: { type: 'boolean' },
      object: { type: 'string' }, variables: { type: 'string' }, server: { type: 'string' },
      format: { type: 'string' }, topic: { type: 'string' }, previous: { type: 'string' },
      id: { type: 'string' }, version: { type: 'string' }, name: { type: 'string' },
    },
  });
  const [command, ...args] = positionals;
  if (values.help || !command || command === 'help') return console.log(help);
  const count = { validate: 1, generate: 2, import: 2, check: 3, test: 2 };
  if (!Object.hasOwn(count, command) || count[command as keyof typeof count] !== args.length)
    throw new Error('Expected a command and its inputs. See odcs --help');
  if ([...args, values.previous, values.variables].filter(file => file === '-').length > 1)
    throw new Error('Only one input may read from stdin');

  const targeted = ['generate', 'import', 'check'].includes(command);
  const target = targeted ? args[0] : undefined;
  const columnar = command === 'generate' && (target === 'arrow' || target === 'parquet');
  if (targeted && !columnar && !['kafka', 'dbt', 'iceberg'].includes(target!)) throw new Error(`Unknown target ${target}`);
  const allowed = new Set(['json']);
  if (command !== 'import') allowed.add('variables').add('references');
  if (command !== 'validate' && !(target === 'dbt' && command === 'import')) allowed.add('object');
  if (command === 'test') allowed.add('closed');
  if (command === 'import') allowed.add('id').add('version').add('name');
  if (target === 'kafka') {
    allowed.add('topic');
    if (command !== 'import') allowed.add('server').add('format');
  }
  if (columnar) allowed.add('previous');
  if (target === 'iceberg' && command !== 'import') {
    allowed.add('previous');
    if (command === 'generate') allowed.add('table');
    if (values.table) allowed.add('server');
  }
  for (const key of Object.keys(values)) {
    if (!allowed.has(key)) throw new Error(`Option --${key} does not apply to this command`);
  }
  const { id, name, version, topic, server, object, format, json: asJson = false } = values;
  if (format !== undefined && format !== 'avro' && format !== 'json') throw new Error('Use --format avro or --format json');

  if (command === 'import') {
    const input = native(target!, args[1]);
    const options = { id, version, name };
    const imported = target === 'dbt' ? fromDbt(input, options)
      : target === 'kafka' ? fromKafka(input, { ...options, object, topic })
      : fromIceberg(input, { ...options, object });
    return process.stdout.write(stringifyContract(imported, asJson ? 'json' : 'yaml'));
  }

  const raw = parseContract(read(args[targeted ? 1 : 0]), { references: values.references });
  const contract = values.variables ? prepareContract(raw, variables(values.variables)) : raw;
  if (command === 'validate') return report([], asJson);
  if (command === 'test') {
    return report(validateJsonRows(contract, read(args[1]), { object, closed: values.closed }), asJson);
  }

  const iceberg = { object, previous: values.previous ? JSON.parse(read(values.previous)) : undefined };
  if (command === 'check') {
    const input = native(target!, args[2]);
    const issues = target === 'dbt' ? checkDbt(contract, input, { object })
      : target === 'kafka' ? checkKafka(contract, input, { object, format, topic, server })
      : checkIceberg(contract, input, iceberg);
    return report(issues, asJson);
  }
  if (target === 'arrow') return json(toArrow(contract, iceberg));
  if (target === 'parquet') return json(toParquet(contract, iceberg));
  if (target === 'kafka') return json(toKafka(contract, { object, format, topic, server }));
  if (target === 'iceberg') return json(values.table ? toIcebergTable(contract, { ...iceberg, server }) : toIceberg(contract, iceberg));
  const properties = toDbt(contract, { object });
  return asJson ? json(properties) : process.stdout.write(stringify(properties, { lineWidth: 0 }));
}

try {
  main();
} catch (error) {
  if (error instanceof ContractError) report(error.diagnostics, process.argv.includes('--json'));
  else {
    console.error(error instanceof Error ? error.message : String(error));
    if (error instanceof Error && 'code' in error && error.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
      console.error('Run odcs --help for usage.');
    }
    process.exitCode = 2;
  }
}
