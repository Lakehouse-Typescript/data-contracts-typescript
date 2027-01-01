import type { Diagnostic } from '../types.ts';
import type { KafkaArtifact, KafkaSubject } from './index.ts';

export type KafkaSchemaRequest = Pick<KafkaSubject, 'schema' | 'schemaType'>;

export interface KafkaRegistry {
  registerSchema(subject: string, request: KafkaSchemaRequest): Promise<{ id: number }>;
  checkCompatibility(subject: string, request: KafkaSchemaRequest, options: { verbose: boolean }):
    Promise<{ isCompatible: boolean; messages?: readonly string[] }>;
}

export interface KafkaSerde {
  encode(subject: string, request: KafkaSchemaRequest, value: unknown): Promise<Uint8Array | null>;
}

function request({ schema, schemaType }: KafkaSubject): KafkaSchemaRequest {
  return { schema, schemaType };
}

export async function checkKafkaCompatibility(client: Pick<KafkaRegistry, 'checkCompatibility'>, artifact: KafkaArtifact) {
  const issues: Diagnostic[] = [];
  for (const role of ['key', 'value'] as const) {
    const entry = artifact[role];
    if (!entry) continue;
    const result = await client.checkCompatibility(entry.subject, request(entry), { verbose: true });
    if (!result.isCompatible) {
      issues.push({ path: '/' + role, code: 'kafka.incompatible', severity: 'error',
        message: result.messages?.join(', ') || `Incompatible schema for ${entry.subject}` });
    }
  }
  return issues;
}

export async function registerKafka(client: Pick<KafkaRegistry, 'registerSchema'>, artifact: KafkaArtifact) {
  const register = async (entry: KafkaSubject) => (await client.registerSchema(entry.subject, request(entry))).id;
  return { ...(artifact.key ? { key: await register(artifact.key) } : {}), value: await register(artifact.value) };
}

export async function encodeKafkaMessage(serde: KafkaSerde, artifact: KafkaArtifact, row: Record<string, unknown>) {
  const fields = artifact.keyFields.map(name => {
    if (!Object.hasOwn(row, name) || row[name] == null) throw new Error(`Missing Kafka key field "${name}"`);
    return [name, row[name]];
  });
  const { key, value } = artifact;
  return {
    key: key ? await serde.encode(key.subject, request(key), Object.fromEntries(fields)) : null,
    value: await serde.encode(value.subject, request(value), row),
  };
}
