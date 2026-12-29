import { fullFormats } from 'ajv-formats/dist/formats.js';

export function formatMatches(name: string, value: string): boolean {
  if (!Object.hasOwn(fullFormats, name)) return true;
  const format = fullFormats[name as keyof typeof fullFormats];
  if (typeof format === 'boolean') return format;
  if (typeof format === 'object' && 'type' in format && format.type === 'number') return true;
  const test = typeof format === 'object' && 'validate' in format ? format.validate : format;
  if (typeof test === 'string') return new RegExp(test).test(value);
  return test instanceof RegExp ? test.test(value) : Boolean((test as (input: string) => boolean)(value));
}
