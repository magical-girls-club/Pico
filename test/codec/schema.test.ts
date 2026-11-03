import { describe, it, expect } from "vitest";
import { parseJson, canonicalJson } from "../../src/codec/json.js";
import {
  validateSchema,
  validateSchemaIsolated,
} from "../../src/codec/schema.js";
describe("wire validation", () => {
  it("rejects duplicate keys, invalid unicode, non-finite and implicit coercions", () => {
    expect(() => parseJson('{"a":1,"a":2}')).toThrow();
    expect(() => canonicalJson({ bad: NaN })).toThrow();
    expect(() => canonicalJson({ bad: undefined })).toThrow();
    expect(() => parseJson('"\\ud800"')).toThrow();
    expect(
      validateSchema(
        {
          type: "object",
          properties: { n: { type: "number" } },
          required: ["n"],
          additionalProperties: false,
        },
        { n: "2" },
      ).valid,
    ).toBe(false);
  });
  it("supports isolated regex validation without blocking the control loop", async () => {
    expect(
      (await validateSchemaIsolated({ type: "string", pattern: "^x+$" }, "xxx"))
        .valid,
    ).toBe(true);
    let responsive = false;
    setTimeout(() => {
      responsive = true;
    }, 5);
    await expect(
      validateSchemaIsolated(
        { type: "string", pattern: "^(a+)+$" },
        "a".repeat(40) + "!",
        { timeoutMs: 100 },
      ),
    ).rejects.toMatchObject({ code: "schema.timeout" });
    expect(responsive).toBe(true);
  });
});
