import type { Diagnostic } from '../types.ts';
import type { KafkaArtifact, KafkaSubject } from './index.ts';

type Request = Pick<KafkaSubject, 'schema' | 'schemaType'>;

interface Registry {
  registerSchema(subject: string, request: Request): Promise<{ id: number }>;
  checkCompatibility(subject: string, request: Request, options: { verbose: boolean }):
    Promise<{ isCompatible: boolean; messages?: readonly string[] }>;
}

interface Serde {
  encode(subject: string, request: Request, value: unknown): Promise<Uint8Array | null>;
}

function request({ schema, schemaType }: KafkaSubject): Request {
  return { schema, schemaType };
}

export async function checkKafkaCompatibility(client: Pick<Registry, 'checkCompatibility'>, artifact: KafkaArtifact) {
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

export async function registerKafka(client: Pick<Registry, 'registerSchema'>, artifact: KafkaArtifact) {
  const register = async (entry: KafkaSubject) => (await client.registerSchema(entry.subject, request(entry))).id;
  return { ...(artifact.key ? { key: await register(artifact.key) } : {}), value: await register(artifact.value) };
}

export async function encodeKafkaMessage(serde: Serde, artifact: KafkaArtifact, row: Record<string, unknown>) {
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
