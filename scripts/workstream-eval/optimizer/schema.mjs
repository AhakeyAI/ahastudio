import { isObject } from './records.mjs';

const TYPES = {
  object: isObject,
  array: Array.isArray,
  string: (value) => typeof value === 'string',
  boolean: (value) => typeof value === 'boolean',
};

/** Checks a session's answer against the few JSON Schema keywords the session prompts use. Returns why it fails, or null. */
export function schemaError(schema, value, location = '$') {
  const fail = (message) => `Structured output violates the session schema at ${location}: ${message}`;
  if (schema.type && !TYPES[schema.type](value)) return fail(`expected ${schema.type}`);
  if (schema.minLength && value.length < schema.minLength) return fail('text is empty');
  if (schema.enum && !schema.enum.includes(value)) return fail(`expected one of ${schema.enum.join(', ')}`);
  if (Array.isArray(value)) {
    if (schema.minItems && value.length < schema.minItems) return fail(`expected at least ${schema.minItems} item(s)`);
    for (const [index, item] of value.entries()) {
      const error = schemaError(schema.items ?? {}, item, `${location}[${index}]`);
      if (error) return error;
    }
  } else if (isObject(value)) {
    const missing = (schema.required ?? []).filter((key) => !Object.hasOwn(value, key));
    if (missing.length) return fail(`missing ${missing.join(', ')}`);
    for (const [key, item] of Object.entries(value)) {
      const property = schema.properties?.[key];
      if (!property) {
        if (schema.additionalProperties === false) return fail(`unexpected ${key}`);
        if (!isObject(schema.additionalProperties)) continue;
      }
      const error = schemaError(property ?? schema.additionalProperties, item, `${location}['${key}']`);
      if (error) return error;
    }
  }
  return null;
}
