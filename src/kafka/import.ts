import { remember } from './metadata.ts';
import type { LogicalTypeOptions, SchemaItemProperty } from '../types.ts';
import type { KafkaFormat, Schema } from './generate.ts';

export function isObject(input: unknown): input is Schema {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
}

export function object(input: unknown): Schema {
  if (!isObject(input)) throw new TypeError('Expected a Kafka schema object');
  return input;
}

function choices(input: unknown) {
  if (!Array.isArray(input) || input.length === 0) throw new TypeError('Expected a list of enum values');
  return input.filter(value => value !== null).map((value: unknown) => {
    if (typeof value !== 'boolean' && typeof value !== 'number' && typeof value !== 'string') {
      throw new TypeError('Expected scalar enum values');
    }
    return { value };
  });
}

function description(input: unknown) {
  return typeof input === 'string' ? { description: input } : {};
}

function nullable(types: unknown[]) {
  if (types.length !== 2 || !types.includes('null')) {
    throw new TypeError('Expected one concrete type and an optional null branch');
  }
  return types.find(type => type !== 'null');
}

function avroNode(input: unknown): SchemaItemProperty {
  const required = !Array.isArray(input);
  const concrete = Array.isArray(input) ? nullable(input) : input;
  const schema = typeof concrete === 'string' ? { type: concrete } : object(concrete);
  const result: SchemaItemProperty = { required, ...description(schema.doc) };
  if (Array.isArray(input) && input[1] === 'null') remember(result, 'avroNullLast', true);
  if (schema.type === 'record' || schema.type === 'enum') {
    const name = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/;
    if (typeof schema.name !== 'string' || !name.test(schema.name)) throw new Error('Expected a valid Avro name');
    remember(result, 'avroName', schema.name);
    if (schema.namespace !== undefined) {
      if (typeof schema.namespace !== 'string' || (schema.namespace && !name.test(schema.namespace))) {
        throw new Error('Expected a valid Avro namespace');
      }
      remember(result, 'avroNamespace', schema.namespace);
    }
  }
  if (schema['x-odcs-enum']) result.enum = choices(schema['x-odcs-enum']);
  if (schema.logicalType !== undefined) {
    const logical = String(schema.logicalType);
    if (logical === 'uuid' && schema.type === 'string') {
      return { ...result, logicalType: 'string', logicalTypeOptions: { format: 'uuid' } };
    }
    if (logical === 'decimal' && schema.type === 'bytes' && Number.isInteger(schema.precision)
      && Number.isInteger(schema.scale ?? 0) && Number(schema.precision) > 0
      && Number(schema.scale ?? 0) >= 0 && Number(schema.scale ?? 0) <= Number(schema.precision)) {
      return { ...result, logicalType: 'number', physicalType: `decimal(${schema.precision},${schema.scale ?? 0})` };
    }
    if (logical === 'date' && schema.type === 'int') return { ...result, logicalType: 'date' };
    if ((logical === 'time-millis' && schema.type === 'int') || (logical === 'time-micros' && schema.type === 'long')) {
      return { ...result, logicalType: 'time', physicalType: logical };
    }
    if (/^(local-)?timestamp-(millis|micros|nanos)$/.test(logical) && schema.type === 'long') {
      return { ...result, logicalType: 'timestamp', physicalType: logical,
        logicalTypeOptions: { timezone: !logical.startsWith('local-') } };
    }
    throw new TypeError(`Unsupported Avro logical type ${logical} on ${schema.type}`);
  }
  switch (schema.type) {
    case 'int': case 'long': return { ...result, logicalType: 'integer', physicalType: schema.type,
      logicalTypeOptions: { format: schema.type === 'int' ? 'i32' : 'i64' } };
    case 'float': case 'double': return { ...result, logicalType: 'number', physicalType: schema.type,
      logicalTypeOptions: { format: schema.type === 'float' ? 'f32' : 'f64' } };
    case 'boolean': case 'string': return { ...result, logicalType: schema.type };
    case 'bytes': return { ...result, logicalType: 'string', logicalTypeOptions: { format: 'binary' } };
    case 'enum':
      if (!Array.isArray(schema.symbols) || schema.symbols.some(s => typeof s !== 'string' || !/^[A-Za-z_]\w*$/.test(s))) {
        throw new Error('Expected valid Avro enum symbols');
      }
      return { ...result, logicalType: 'string', enum: choices(schema.symbols) };
    case 'array':
      if (schema['x-odcs-vector']) {
        return { ...result, logicalType: 'vector', logicalTypeOptions: object(schema['x-odcs-vector']) };
      }
      return { ...result, logicalType: 'array', items: avroNode(schema.items) };
    case 'map': return { ...result, logicalType: 'map', map: {
      key: { logicalType: 'string', required: true }, value: avroNode(schema.values),
    } };
    case 'record': {
      if (typeof schema.name !== 'string' || !Array.isArray(schema.fields)) throw new TypeError('Expected Avro record name and fields');
      const properties = schema.fields.map((entry: unknown) => {
        const field = object(entry);
        if (typeof field.name !== 'string' || !/^[A-Za-z_]\w*$/.test(field.name)) throw new TypeError('Expected a valid Avro field name');
        const property = { name: field.name, ...avroNode(field.type), ...description(field.doc) };
        if (field.default !== undefined) {
          if (field.default === null && property.required) throw new Error(`Invalid null default for ${field.name}`);
          if (field.default !== null) remember(property, 'avroDefault', field.default);
        } else if (!property.required) remember(property, 'avroOmitDefault', true);
        return property;
      });
      return { ...result, logicalType: 'object', properties };
    }
    default: throw new TypeError(`Unsupported Avro type ${schema.type}`);
  }
}

function jsonNode(input: unknown, present = true): SchemaItemProperty {
  const schema = object(input);
  const type = Array.isArray(schema.type) ? nullable(schema.type) : schema.type;
  const result: SchemaItemProperty = {
    required: present && !Array.isArray(schema.type),
    ...description(schema.description),
  };
  if (!present && !Array.isArray(schema.type)) remember(result, 'jsonNonNullable', true);
  for (const key of ['$ref', '$dynamicRef', 'anyOf', 'allOf', 'oneOf', 'not', 'if', 'const', 'patternProperties',
    'dependentRequired', 'dependentSchemas', 'dependencies', 'unevaluatedProperties', 'prefixItems', 'contains', 'unevaluatedItems']) {
    if (Object.hasOwn(schema, key)) throw new Error(`Unsupported JSON Schema keyword ${key}`);
  }
  if (schema.enum !== undefined) result.enum = choices(schema.enum);
  const options: LogicalTypeOptions = {};
  const pick = (...keys: string[]) => Object.assign(options,
    Object.fromEntries(keys.filter(key => key in schema).map(key => [key, schema[key]])));
  switch (type) {
    case 'object': {
      if (isObject(schema.additionalProperties) && schema.properties === undefined) {
        const key = jsonNode(schema.propertyNames ?? { type: 'string' });
        if (key.logicalType !== 'string') throw new Error('Expected string map keys');
        return { ...result, logicalType: 'map', map: { key, value: jsonNode(schema.additionalProperties) } };
      }
      if (schema.propertyNames !== undefined) throw new Error('Use propertyNames on JSON maps');
      if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean') {
        throw new Error('Mixed JSON record and map properties require separate fields');
      }
      if (schema.additionalProperties !== false) remember(result, 'jsonOpen', true);
      pick('maxProperties', 'minProperties');
      const required = schema.required ?? [];
      if (!Array.isArray(required) || new Set(required).size !== required.length) throw new Error('Expected a list of required JSON properties');
      const properties = object(schema.properties);
      if (required.some(key => typeof key !== 'string' || !Object.hasOwn(properties, key))) {
        throw new Error('Expected declared fields for required JSON properties');
      }
      result.properties = Object.entries(properties).map(([name, child]) => ({
        name, ...jsonNode(child, required.includes(name)),
      }));
      const present = result.properties.filter(p => !p.required && required.includes(p.name));
      if (present.length) options.required = present.map(p => p.name);
      break;
    }
    case 'array':
      if (schema['x-odcs-vector']) {
        return { ...result, logicalType: 'vector', logicalTypeOptions: object(schema['x-odcs-vector']) };
      }
      pick('minItems', 'maxItems', 'uniqueItems');
      result.items = jsonNode(schema.items);
      break;
    case 'string':
      if (schema.format === 'date-time' || schema.format === 'date' || schema.format === 'time') {
        if (schema['x-odcs-temporal']) result.logicalTypeOptions = object(schema['x-odcs-temporal']);
        return { ...result, logicalType: schema.format === 'date-time' ? 'timestamp' : schema.format };
      }
      pick('format', 'pattern', 'minLength', 'maxLength');
      break;
    case 'integer': case 'number':
      pick('minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf');
      if (typeof schema['x-odcs-format'] === 'string') options.format = schema['x-odcs-format'];
      break;
    case 'boolean': break;
    default: throw new TypeError(`Expected a concrete JSON Schema type, received ${type}`);
  }
  if (Object.keys(options).length) result.logicalTypeOptions = options;
  return { ...result, logicalType: type };
}

export function readRecord(schema: Schema, format: KafkaFormat) {
  const record = format === 'avro' ? avroNode(schema) : jsonNode(schema);
  if (!record.properties) throw new TypeError('Expected a Kafka record with named fields');
  if (record.logicalTypeOptions) remember(record, 'jsonRootOptions', record.logicalTypeOptions);
  return { properties: record.properties, customProperties: record.customProperties };
}
