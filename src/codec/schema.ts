import Ajv from "ajv";
import type { JsonObject } from "../contracts/common.js";
import { canonicalJson } from "./json.js";
import { DomainError } from "./errors.js";

const validators = new Map<string, Ajv.ValidateFunction>();
const makeAjv = () =>
  new Ajv({
    allErrors: true,
    jsonPointers: true,
    coerceTypes: false,
    useDefaults: false,
    removeAdditional: false,
    validateSchema: true,
    strictKeywords: true,
    schemaId: "auto",
  });
function compile(
  schema: JsonObject,
  trustedExpressions = false,
): Ajv.ValidateFunction {
  const key = canonicalJson(schema, {
    maxBytes: 256 * 1024,
    maxDepth: 32,
    maxNodes: 10_000,
  });
  if (
    typeof schema.$schema === "string" &&
    !/^https?:\/\/json-schema.org\/draft-07\/schema#?$/.test(schema.$schema)
  )
    throw new DomainError(
      "unsupported",
      "schema.dialect",
      "This validator supports JSON Schema draft-07.",
    );
  const scan = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      value.forEach(scan);
      return;
    }
    const record = value as Record<string, unknown>;
    if (
      record.$ref &&
      (typeof record.$ref !== "string" || !record.$ref.startsWith("#/"))
    )
      throw new DomainError(
        "unsupported",
        "schema.reference",
        "External schema references are not allowed.",
      );
    // Untrusted regular expressions require the bounded worker validator, never the synchronous admission path.
    if (
      !trustedExpressions &&
      ("pattern" in record || "patternProperties" in record)
    )
      throw new DomainError(
        "unsupported",
        "schema.pattern",
        "Regular-expression schemas require isolated validation.",
      );
    Object.values(record).forEach(scan);
  };
  scan(schema);
  const cacheKey = `${trustedExpressions ? "trusted" : "safe"}:${key}`;
  let fn = validators.get(cacheKey);
  if (!fn) {
    try {
      fn = makeAjv().compile(schema);
    } catch {
      throw new DomainError(
        "unsupported",
        "schema.invalid",
        "Unsupported or invalid input schema.",
      );
    }
    if (validators.size >= 256)
      validators.delete(validators.keys().next().value!);
    validators.set(cacheKey, fn);
  }
  return fn;
}
export function validateSchema(
  schema: JsonObject,
  value: unknown,
): { valid: boolean; errors: string[] } {
  canonicalJson(value, {
    maxBytes: 32 * 1024 * 1024,
    maxDepth: 64,
    maxNodes: 100_000,
  });
  const fn = compile(schema);
  const valid = fn(value) === true;
  return {
    valid,
    errors: (fn.errors ?? [])
      .slice(0, 20)
      .map(
        (error) => `${error.dataPath || "/"} ${error.message ?? error.keyword}`,
      ),
  };
}
export function assertSchema(schema: JsonObject, value: unknown): void {
  const result = validateSchema(schema, value);
  if (!result.valid)
    throw new DomainError(
      "validation",
      "schema.arguments",
      result.errors.join("; "),
    );
}

/** Only source-owned, reviewed schemas may execute synchronous regular expressions. */
export function validateTrustedSchema(
  schema: JsonObject,
  value: unknown,
): { valid: boolean; errors: string[] } {
  canonicalJson(value, {
    maxBytes: 32 * 1024 * 1024,
    maxDepth: 64,
    maxNodes: 100_000,
  });
  const fn = compile(schema, true);
  const valid = fn(value) === true;
  return {
    valid,
    errors: (fn.errors ?? [])
      .slice(0, 20)
      .map((error) =>
        `${error.dataPath || "/"} ${error.message ?? error.keyword}`.slice(
          0,
          300,
        ),
      ),
  };
}
export function assertTrustedSchema(schema: JsonObject, value: unknown): void {
  const result = validateTrustedSchema(schema, value);
  if (!result.valid)
    throw new DomainError(
      "validation",
      "schema.arguments",
      result.errors.join("; "),
    );
}

/** Validate untrusted schemas in a disposable, bounded worker (including regular expressions). */
export async function validateSchemaIsolated(
  schema: JsonObject,
  value: unknown,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<{ valid: boolean; errors: string[] }> {
  const [{ Worker }, { createRequire }] = await Promise.all([
    import("node:worker_threads"),
    import("node:module"),
  ]);
  canonicalJson(schema, {
    maxBytes: 256 * 1024,
    maxDepth: 32,
    maxNodes: 10_000,
  });
  canonicalJson(value, {
    maxBytes: 32 * 1024 * 1024,
    maxDepth: 64,
    maxNodes: 100_000,
  });
  if (isolatedActive >= 2)
    throw new DomainError(
      "quota",
      "schema.capacity",
      "Schema validation capacity is busy.",
    );
  if (options.signal?.aborted)
    throw new DomainError(
      "unavailable",
      "schema.cancelled",
      "Schema validation was cancelled.",
    );
  isolatedActive++;
  try {
    return await new Promise((resolve, reject) => {
      const worker = new Worker(
        `const {parentPort,workerData}=require('node:worker_threads');
        try {const Ajv=require(workerData.ajv);const ajv=new Ajv({allErrors:false,coerceTypes:false,useDefaults:false,removeAdditional:false,strictKeywords:true});
        const fn=ajv.compile(workerData.schema);const valid=fn(workerData.value)===true;
        parentPort.postMessage({valid,errors:(fn.errors||[]).slice(0,20).map(e=>(e.dataPath||'/')+' '+e.message)});
        }catch(e){parentPort.postMessage({error:true});}`,
        {
          eval: true,
          workerData: {
            ajv: createRequire(import.meta.url).resolve("ajv"),
            schema,
            value,
          },
          resourceLimits: {
            maxOldGenerationSizeMb: 64,
            maxYoungGenerationSizeMb: 16,
          },
        },
      );
      let settled = false;
      const finish = (
        error: unknown,
        result?: { valid: boolean; errors: string[] },
      ) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", abort);
        void worker.terminate();
        if (error) reject(error);
        else resolve(result!);
      };
      const abort = () =>
        finish(
          new DomainError(
            "unavailable",
            "schema.cancelled",
            "Schema validation was cancelled.",
          ),
        );
      const timer = setTimeout(
        () =>
          finish(
            new DomainError(
              "quota",
              "schema.timeout",
              "Schema validation exceeded its CPU budget.",
            ),
          ),
        Math.min(1000, Math.max(20, options.timeoutMs ?? 250)),
      );
      options.signal?.addEventListener("abort", abort, { once: true });
      worker.once("error", () =>
        finish(
          new DomainError(
            "unsupported",
            "schema.invalid",
            "Schema validation failed.",
          ),
        ),
      );
      worker.once("exit", () => {
        if (!settled)
          finish(
            new DomainError(
              "unsupported",
              "schema.worker",
              "Schema validator stopped.",
            ),
          );
      });
      worker.once(
        "message",
        (result: { error?: boolean; valid: boolean; errors: string[] }) =>
          result.error
            ? finish(
                new DomainError(
                  "unsupported",
                  "schema.invalid",
                  "Unsupported or invalid input schema.",
                ),
              )
            : finish(undefined, result),
      );
    });
  } finally {
    isolatedActive--;
  }
}
let isolatedActive = 0;
