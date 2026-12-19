import vm from 'node:vm';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { documentInvalid, schemaInvalid, validationTimedOut } from './errors.js';

export const SCHEMA_MAX_BYTES = 32 * 1024;
export const SCHEMA_MAX_DEPTH = 32;
const VALIDATOR_CACHE_SIZE = 500;
export const COMPILE_BUDGET_MS = 500;
export const VALIDATE_BUDGET_MS = 50;

const TIMED_OUT = Symbol('timed out');
const budgetContext = vm.createContext({ run: (): unknown => undefined });
const runInBudget = new vm.Script('run()');

/**
 * Runs `fn` and stops it after `ms`. A small operator schema can still cost
 * seconds or gigabytes per document (a $ref chain that branches at each step
 * is exponential, a wide anyOf runs once per array item), and this runs on the
 * event loop every tenant shares. The vm watchdog interrupts any synchronous
 * JavaScript, including Ajv's generated functions.
 */
function withinBudget<T>(fn: () => T, ms: number): T | typeof TIMED_OUT {
  budgetContext.run = fn;
  try {
    return runInBudget.runInContext(budgetContext, { timeout: ms }) as T;
  } catch (err) {
    if ((err as { code?: string }).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return TIMED_OUT;
    throw err;
  } finally {
    budgetContext.run = () => undefined;
  }
}

/** Keywords whose value maps names to subschemas, so its own keys are names and not keywords. */
const NAME_MAPS = new Set(['properties', '$defs', 'definitions', 'dependentSchemas']);

function newAjv(): Ajv2020 {
  // A fresh instance per schema: Ajv keeps every schema it compiled, keyed by
  // $id, so one shared instance would let one collection's schema resolve
  // another's and would grow without bound.
  const ajv = new Ajv2020({
    strict: true,
    strictTypes: false,
    strictTuples: false,
    strictRequired: false,
    allowUnionTypes: true,
    allErrors: false,
  });
  addFormats.default(ajv, { mode: 'fast' });
  return ajv;
}

function assertShape(node: unknown, depth: number, keysAreNames = false): void {
  if (depth > SCHEMA_MAX_DEPTH) throw schemaInvalid(`it is nested more than ${SCHEMA_MAX_DEPTH} levels deep.`);
  if (Array.isArray(node)) {
    for (const item of node) assertShape(item, depth + 1);
    return;
  }
  if (node === null || typeof node !== 'object') return;
  for (const [key, value] of Object.entries(node)) {
    if (keysAreNames) {
      assertShape(value, depth + 1);
      continue;
    }
    if (key === '$id') throw schemaInvalid('$id is not supported.');
    // An operator's regular expression would run against every document on
    // the shared event loop, and a backtracking one can stall the server.
    if (key === 'patternProperties' || (key === 'pattern' && typeof value === 'string')) {
      throw schemaInvalid(`${key} is not supported.`);
    }
    // No loader is configured, so Ajv cannot fetch anything; this refuses the
    // attempt with a clear answer rather than an unresolved-reference error.
    if ((key === '$ref' || key === '$dynamicRef') && typeof value === 'string' && !value.startsWith('#')) {
      throw schemaInvalid(`${key} "${value.slice(0, 100)}" points outside the schema.`);
    }
    assertShape(value, depth + 1, NAME_MAPS.has(key));
  }
}

/** Throws APP_DATA_SCHEMA_INVALID unless `schema` is safe to store and compiles. */
export function compileCollectionSchema(schema: unknown): ValidateFunction {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
    throw schemaInvalid('it is not a JSON object.');
  }
  if ((schema as { type?: unknown }).type !== 'object') throw schemaInvalid('its root must be { "type": "object" }.');
  const bytes = Buffer.byteLength(JSON.stringify(schema), 'utf8');
  if (bytes > SCHEMA_MAX_BYTES) throw schemaInvalid(`it is ${bytes} bytes; the limit is ${SCHEMA_MAX_BYTES}.`);
  assertShape(schema, 0);
  let compiled: ValidateFunction | typeof TIMED_OUT;
  try {
    compiled = withinBudget(() => newAjv().compile(schema), COMPILE_BUDGET_MS);
  } catch (err) {
    throw schemaInvalid(err instanceof Error ? err.message.slice(0, 300) : 'it does not compile.');
  }
  if (compiled === TIMED_OUT) throw schemaInvalid(`it took more than ${COMPILE_BUDGET_MS} ms to compile.`);
  return compiled;
}

const validators = new Map<string, ValidateFunction>();

/** The compiled validator for one version of a collection's schema, cached. */
function validatorFor(collection: { id: string; updatedAt: Date; jsonSchema: unknown }): ValidateFunction {
  const cacheKey = `${collection.id}:${collection.updatedAt.getTime()}`;
  const cached = validators.get(cacheKey);
  if (cached) return cached;
  const validate = compileCollectionSchema(collection.jsonSchema);
  if (validators.size >= VALIDATOR_CACHE_SIZE) validators.delete(validators.keys().next().value!);
  validators.set(cacheKey, validate);
  return validate;
}

/** Throws APP_DATA_DOCUMENT_INVALID when `data` does not satisfy the collection's schema. */
export function assertDocumentMatches(
  collection: { id: string; updatedAt: Date; jsonSchema: unknown },
  data: unknown,
): void {
  const validate = validatorFor(collection);
  const valid = withinBudget(() => validate(data), VALIDATE_BUDGET_MS);
  if (valid === TIMED_OUT) throw validationTimedOut(VALIDATE_BUDGET_MS);
  if (valid) return;
  throw documentInvalid(
    (validate.errors ?? []).map((e) => ({ path: e.instancePath || '/', message: e.message ?? 'is invalid' })),
  );
}
