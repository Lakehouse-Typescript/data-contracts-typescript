export type Scalar = string | number | boolean | null;

export interface Diagnostic {
  /** JSON Pointer within the input document. */
  path: string;
  code: string;
  message: string;
  severity?: 'error' | 'warning' | 'info';
}

export interface ImportOptions {
  id?: string;
  version?: string;
  name?: string;
}

export interface CustomProperty {
  id?: string;
  property: string;
  value: unknown;
  description?: string;
  vendor?: string;
}

export interface AuthoritativeDefinition {
  id?: string;
  url: string;
  type: string;
  description?: string;
}

interface Annotations {
  id?: string;
  description?: string;
  customProperties?: CustomProperty[];
  authoritativeDefinitions?: AuthoritativeDefinition[];
  tags?: string[];
}

export type Context = string | {
  instructions?: string;
  verifiedStatements?: (Omit<Annotations, 'description'> & { question: string; answer?: string })[];
  constraints?: (Omit<Annotations, 'description'> & { constraint: string })[];
};

export interface Role {
  id?: string;
  role: string;
  description?: string;
  access?: string;
  firstLevelApprovers?: string;
  secondLevelApprovers?: string;
  customProperties?: CustomProperty[];
}

export type ServerType =
  | 'api' | 'athena' | 'azure' | 'bigquery' | 'btrieve' | 'clickhouse' | 'databricks'
  | 'denodo' | 'dremio' | 'duckdb' | 'exasol' | 'fastobjects' | 'glue' | 'hana'
  | 'cloudsql' | 'db2' | 'hive' | 'iceberg' | 'impala' | 'informix' | 'ingres'
  | 'kafka' | 'kinesis' | 'local' | 'mysql' | 'oracle' | 'poet' | 'postgresql'
  | 'postgres' | 'presto' | 'pubsub' | 'redshift' | 's3' | 'sftp' | 'snowflake'
  | 'sqlserver' | 'synapse' | 'teradata' | 'trino' | 'vectorwise' | 'versant'
  | 'vertica' | 'zen' | 'custom';

export interface Server {
  id?: string;
  server: string;
  type: ServerType;
  description?: string;
  environment?: string;
  roles?: Role[];
  customProperties?: CustomProperty[];
  host?: string;
  port?: string | number;
  format?: string;
  encoding?: string;
  catalog?: string;
  catalogUrl?: string;
  namespace?: string;
  warehouse?: string;
  account?: string;
  database?: string;
  dataset?: string;
  delimiter?: string;
  endpointUrl?: string;
  location?: string;
  path?: string;
  project?: string;
  region?: string;
  regionName?: string;
  schema?: string;
  serviceName?: string;
  stagingDir?: string;
  stream?: string;
  workgroup?: string;
}

export interface TeamMember extends Annotations {
  username: string;
  name?: string;
  role?: string;
  dateIn?: string;
  dateOut?: string;
  replacedByUsername?: string;
}

export interface Team extends Annotations {
  name?: string;
  members?: TeamMember[];
}

export interface SupportItem {
  id?: string;
  channel: string;
  url?: string;
  description?: string;
  tool?: string;
  scope?: string;
  invitationUrl?: string;
  customProperties?: CustomProperty[];
}

export interface ServiceLevelAgreementProperty extends Omit<Annotations, 'tags'> {
  property: string;
  value: Scalar;
  valueExt?: Scalar;
  unit?: string;
  element?: string;
  driver?: string;
  scheduler?: string;
  schedule?: string;
}

export interface QualityOperators {
  mustBe?: unknown;
  mustNotBe?: unknown;
  mustBeGreaterThan?: number;
  mustBeGreaterOrEqualTo?: number;
  mustBeLessThan?: number;
  mustBeLessOrEqualTo?: number;
  mustBeBetween?: [number, number];
  mustNotBeBetween?: [number, number];
}

export interface DataQuality extends Annotations, QualityOperators {
  type?: 'text' | 'library' | 'sql' | 'custom';
  name?: string;
  dimension?: 'accuracy' | 'completeness' | 'conformity' | 'consistency' | 'coverage' | 'timeliness' | 'uniqueness';
  businessImpact?: string;
  method?: string;
  schedule?: string;
  scheduler?: string;
  severity?: string;
  unit?: string;
  metric?: 'nullValues' | 'missingValues' | 'invalidValues' | 'duplicateValues' | 'rowCount';
  arguments?: Record<string, unknown>;
  rule?: string;
  query?: string;
  engine?: string;
  implementation?: string | Record<string, unknown>;
}

export interface Relationship {
  id?: string;
  type?: 'foreignKey';
  from?: string | string[];
  to: string | string[];
  customProperties?: CustomProperty[];
}

export interface SchemaElement extends Annotations {
  name?: string;
  physicalName?: string;
  physicalType?: string;
  businessName?: string;
  deprecated?: boolean;
  synonyms?: {
    id?: string;
    synonym: string;
    description?: string;
    locale?: string;
    source?: string;
    status?: string;
    customProperties?: CustomProperty[];
  }[];
  quality?: DataQuality[];
  properties?: SchemaProperty[];
}

export interface SchemaObject extends SchemaElement {
  name: string;
  logicalType?: 'object';
  dataGranularityDescription?: string;
  relationships?: (Relationship & { from: string | string[] })[];
  context?: Context;
}

export type LogicalType =
  | 'string' | 'date' | 'timestamp' | 'time' | 'number' | 'integer'
  | 'object' | 'array' | 'boolean' | 'map' | 'vector';

export interface LogicalTypeOptions {
  format?: string;
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  timezone?: boolean;
  defaultTimezone?: string;
  multipleOf?: number;
  minimum?: number | string;
  maximum?: number | string;
  exclusiveMinimum?: number | string;
  exclusiveMaximum?: number | string;
  minProperties?: number;
  maxProperties?: number;
  required?: string[];
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  dimensions?: number;
  elementType?: 'bfloat16' | 'binary' | 'float16' | 'float32' | 'float64' | 'int8' | 'uint8';
  distanceMetric?: 'cosine' | 'dotProduct' | 'euclidean' | 'hamming' | 'manhattan';
  embeddingModel?: string;
  embeddingModelVersion?: string;
  normalized?: boolean;
}

export interface EnumValue extends Annotations {
  value: Scalar;
  label?: string;
}

export interface SchemaItemProperty extends SchemaElement {
  logicalType?: LogicalType;
  logicalTypeOptions?: LogicalTypeOptions;
  required?: boolean;
  unique?: boolean;
  primaryKey?: boolean;
  primaryKeyPosition?: number;
  partitioned?: boolean;
  partitionKeyPosition?: number;
  semanticType?: 'column' | 'measure' | 'dimension';
  classification?: string;
  encryptedName?: string;
  transformSourceObjects?: string[];
  transformLogic?: string;
  transformDescription?: string;
  examples?: unknown[];
  enum?: EnumValue[];
  criticalDataElement?: boolean;
  relationships?: (Relationship & { from?: never })[];
  items?: SchemaItemProperty;
  map?: { key: SchemaItemProperty; value: SchemaItemProperty };
}

export interface SchemaProperty extends SchemaItemProperty {
  name: string;
}

export interface DataContract extends Omit<Annotations, 'description'> {
  apiVersion: 'v3.2.0' | 'v3.1.0' | 'v3.0.2' | 'v3.0.1' | 'v3.0.0' | 'v2.2.2' | 'v2.2.1' | 'v2.2.0';
  kind: 'DataContract';
  id: string;
  version: string;
  name?: string;
  status?: string;
  tenant?: string;
  domain?: string;
  dataProduct?: string;
  contractCreatedTs?: string;
  description?: Pick<Annotations, 'authoritativeDefinitions' | 'customProperties'> & {
    purpose?: string;
    limitations?: string;
    usage?: string;
  };
  context?: Context;
  schema?: SchemaObject[];
  servers?: Server[];
  support?: SupportItem[];
  price?: { id?: string; priceAmount?: number; priceCurrency?: string; priceUnit?: string };
  team?: Team | TeamMember[];
  roles?: Role[];
  slaDefaultElement?: string;
  slaProperties?: ServiceLevelAgreementProperty[];
}
