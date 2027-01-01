import { assertContract, createContract, physicalName, prepareContract, primaryKeys, selectObject } from '../core.ts';
import type { DataContract, Diagnostic, ImportOptions, SchemaItemProperty, SchemaObject } from '../types.ts';
import { avro, json, type KafkaFormat } from './generate.ts';
import { pointer } from '../model.ts';
import { detail, remember } from './metadata.ts';
import { isObject, object, readRecord } from './import.ts';

export type { KafkaFormat };
export * from './registry.ts';

export interface KafkaOptions {
  object?: string;
  topic?: string;
  format?: KafkaFormat;
  server?: string;
}

export interface KafkaSubject<Format extends KafkaFormat = KafkaFormat> {
  subject: string;
  schemaType: Uppercase<Format>;
  schema: string;
}

export interface KafkaArtifact<Format extends KafkaFormat = KafkaFormat> {
  topic: string;
  brokers?: string[];
  keyFields: string[];
  key?: KafkaSubject<Format>;
  value: KafkaSubject<Format>;
}

function selectedFormat(value: unknown): KafkaFormat {
  switch (String(value).toLowerCase()) {
    case 'avro': return 'avro';
    case 'json': case 'jsonschema': case 'json-schema': return 'json';
    default: throw new Error(`Unsupported Kafka format ${value}`);
  }
}

export function toKafka<Format extends KafkaFormat>(
  contract: DataContract, options: KafkaOptions & { format: Format },
): KafkaArtifact<Format>;
export function toKafka(contract: DataContract, options?: KafkaOptions): KafkaArtifact;
export function toKafka(contract: DataContract, options: KafkaOptions = {}): KafkaArtifact {
  const prepared = prepareContract(contract);
  const source = selectObject(prepared, options.object);
  const servers = prepared.servers?.filter(s => s.type === 'kafka') ?? [];
  const server = options.server ? servers.find(s => s.server === options.server) : servers[0];
  if (options.server && !server) throw new Error(`Unknown Kafka server ${options.server}`);
  if (!options.server && servers.length > 1) throw new Error('Select a Kafka server by name');
  const format = selectedFormat(options.format ?? server?.format ??
    detail(source, 'format') ?? 'avro');
  const topic = options.topic ?? physicalName(source);
  if (!/^[a-zA-Z0-9_.-]{1,249}$/.test(topic) || topic === '.' || topic === '..') {
    throw new Error(`Invalid Kafka topic "${topic}"`);
  }
  const keys = primaryKeys(source);
  function subject(isKey: boolean): KafkaSubject {
    const name = source.name + (isKey ? 'Key' : '');
    const root: SchemaItemProperty = {
      name, required: true, logicalType: 'object', properties: isKey ? keys : source.properties,
      description: isKey ? undefined : source.description,
    };
    const details = isKey ? detail(source, 'keyDetails') : source.customProperties;
    if (Array.isArray(details)) root.customProperties = details;
    const rootOptions = detail(root, 'jsonRootOptions');
    if (isObject(rootOptions)) {
      const { minProperties, maxProperties, required } = rootOptions;
      root.logicalTypeOptions = {
        ...(typeof minProperties === 'number' && { minProperties }),
        ...(typeof maxProperties === 'number' && { maxProperties }),
        ...(Array.isArray(required) && { required }),
      };
    }
    const schema = format === 'avro' ? avro(root, name)
      : { $schema: 'https://json-schema.org/draft/2020-12/schema', title: name, ...json(root) };
    return { subject: topic + (isKey ? '-key' : '-value'), schemaType: format === 'avro' ? 'AVRO' : 'JSON',
      schema: JSON.stringify(schema) };
  }
  return {
    topic,
    ...(server?.host ? { brokers: server.host.split(',').map(host => host.trim()) } : {}),
    keyFields: keys.map(physicalName),
    ...(keys.length ? { key: subject(true) } : {}),
    value: subject(false),
  };
}

function parse(input: unknown) {
  return object(typeof input === 'string' ? JSON.parse(input) : input);
}

function readSubject(input: unknown) {
  const wrapper = parse(input);
  const schema = wrapper.schema === undefined ? wrapper : parse(wrapper.schema);
  const format = selectedFormat(wrapper.schemaType ?? (schema.type === 'record' ? 'avro' : 'json'));
  return { schema, format, subject: typeof wrapper.subject === 'string' ? wrapper.subject : undefined };
}

function unpack(input: unknown) {
  const data = parse(input);
  const value = readSubject(data.value ?? data);
  const key = data.key == null ? undefined : readSubject(data.key);
  const topic = typeof data.topic === 'string' ? data.topic : value.subject?.replace(/-value$/, '');
  return { data, topic, key, value };
}

export function fromKafka(input: unknown, options: ImportOptions & { object?: string; topic?: string } = {}): DataContract {
  const { data, topic, key, value } = unpack(input);
  const schema = value.schema;
  const name = options.object ?? (typeof schema.name === 'string' ? schema.name :
    typeof schema.title === 'string' ? schema.title : topic ?? options.topic ?? 'record');
  const physical = options.topic ?? topic ?? name;
  const { properties, customProperties } = readRecord(schema, value.format);
  const description = schema.doc ?? schema.description;
  const source: SchemaObject = {
    name, logicalType: 'object', physicalName: physical, physicalType: 'topic', properties,
    ...(customProperties && { customProperties }),
    ...(typeof description === 'string' ? { description } : {}),
  };
  if (key) {
    if (key.format !== value.format) throw new Error('Expected matching key and value formats');
    const keyRecord = readRecord(key.schema, key.format);
    if (!keyRecord.properties.length) throw new Error('Expected at least one Kafka key field');
    if (keyRecord.customProperties) remember(source, 'keyDetails', keyRecord.customProperties);
    keyRecord.properties.forEach((field, index) => {
      const property = properties.find(p => p.name === field.name);
      if (!property || property.primaryKey || !field.required || !property.required
        || property.logicalType !== field.logicalType || property.physicalType !== field.physicalType
        || property.logicalTypeOptions?.format !== field.logicalTypeOptions?.format) {
        throw new Error(`Kafka key field ${field.name} must match one value field`);
      }
      property.primaryKey = true;
      property.primaryKeyPosition = index + 1;
    });
  }
  const brokers = data.brokers;
  if (brokers === undefined && value.format === 'json') {
    remember(source, 'format', 'json');
  }
  const contract = createContract([source], options);
  if (brokers !== undefined) {
    if (!Array.isArray(brokers) || !brokers.length || !brokers.every(b => typeof b === 'string' && b.trim())) {
      throw new Error('Expected a list of Kafka brokers');
    }
    contract.servers = [{ type: 'kafka', server: 'kafka', host: brokers.join(','), format: value.format }];
    assertContract(contract);
  }
  return contract;
}

const annotations = new Set(['title', '$schema', '$id', 'doc', 'description', 'examples']);

function compare(expected: unknown, actual: unknown, path: string, issues: Diagnostic[]) {
  if (expected === actual) return;
  if (isObject(expected) && isObject(actual)) {
    for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
      if (annotations.has(key) && !path.endsWith('/properties')) continue;
      if (key === 'propertyNames' && actual[key] === undefined && isObject(expected[key])
        && expected[key].type === 'string' && Object.keys(expected[key]).length === 1) continue;
      if (key === 'additionalProperties' && actual[key] === true && expected[key] === undefined
        && expected.type === 'object') continue;
      const left = Object.hasOwn(expected, key) ? expected[key] : undefined;
      const right = Object.hasOwn(actual, key) ? actual[key] : undefined;
      compare(left, right, pointer(path, key), issues);
    }
    return;
  }
  if (Array.isArray(expected) && Array.isArray(actual)) {
    const unordered = path.endsWith('/required') || path.endsWith('/enum')
      || path.endsWith('/type') && actual.includes('null') && !path.includes('/fields/');
    const left = unordered ? [...expected].sort() : expected;
    const right = unordered ? [...actual].sort() : actual;
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
      compare(left[i], right[i], path + '/' + i, issues);
    }
    return;
  }
  const message = expected === undefined ? 'Unexpected schema element' : actual === undefined ? 'Missing schema element'
    : `Expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`;
  issues.push({ path, code: 'kafka.drift', message, severity: 'error' });
}

export function checkKafka(contract: DataContract, input: unknown, options: KafkaOptions = {}): Diagnostic[] {
  const expected = toKafka(contract, options);
  let actual: ReturnType<typeof unpack>;
  try {
    actual = unpack(input);
  } catch (error) {
    return [{ path: '', code: 'kafka.invalid', message: String(error), severity: 'error' }];
  }
  const { data, topic, value, key } = actual;
  const issues: Diagnostic[] = [];
  if (topic !== undefined) compare(expected.topic, topic, '/topic', issues);
  if (data.keyFields !== undefined) compare(expected.keyFields, data.keyFields, '/keyFields', issues);
  function check(left: KafkaSubject | undefined, right: ReturnType<typeof readSubject> | undefined, path: string) {
    if (left && right) {
      if (right.subject !== undefined) compare(left.subject, right.subject, path + '/subject', issues);
      compare(left.schemaType.toLowerCase(), right.format, path + '/schemaType', issues);
      compare(parse(left.schema), right.schema, path + '/schema', issues);
    } else if (left || right) {
      compare(left, right, path, issues);
    }
  }
  check(expected.value, value, '/value');
  if ('value' in data) check(expected.key, key, '/key');
  return issues;
}
