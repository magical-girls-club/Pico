import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Persistence } from "../../src/contracts/persistence.js";
import type { Revision } from "../../src/contracts/common.js";
import { openPersistence } from "../../src/persistence/index.js";
import { createModelService } from "../../src/model/service.js";

const dirs: string[] = [];
const databases: Persistence[] = [];
function temporaryDatabase(): Persistence {
  const dir = mkdtempSync(join(tmpdir(), "pico-model-admission-"));
  dirs.push(dir);
  const persistence = openPersistence({ path: join(dir, "runtime.sqlite") });
  databases.push(persistence);
  return persistence;
}
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe("model call admission", () => {
  it("bounds concurrent primary and auxiliary calls and joins duplicate in-flight invocations", async () => {
    const persistence = temporaryDatabase();
    let active = 0;
    let maximum = 0;
    let fetchCount = 0;
    const service = createModelService({
      persistence,
      maxConcurrency: 1,
      maxQueue: 1,
      retryDelayMs: 0,
      secrets: {
        resolve: async () => {
          throw new Error("unused");
        },
      },
      fetch: async () => {
        fetchCount++;
        active++;
        maximum = Math.max(maximum, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active--;
        return new Response(
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    service.registerModelAdapter({
      id: "openai-chat-completions",
      protocols: ["chat-completions"],
    });
    const context = {
      operationId: "provider",
      actor: { principalId: "test", kind: "runtime" as const },
      receiverAuthority: persistence.authority,
      requiredContract: { name: "model.provider", major: 1 },
    };
    service.putProvider(
      context,
      {
        id: "p",
        typeId: "openai-compatible",
        label: "test",
        revision: "1" as Revision,
        baseUrl: "http://127.0.0.1:9000/v1",
        protocol: "chat-completions",
        models: ["m"],
      },
      [
        {
          id: "m",
          name: "m",
          label: "m",
          protocol: "chat-completions",
          supportsImages: true,
          parameterSchema: { type: "object" },
        },
      ],
    );
    const selection = {
      instanceId: "p",
      modelId: "m",
      adapterId: "openai-chat-completions",
      parameters: {},
    };
    const makeRequest = (invocationId: string) => ({
      invocationId,
      operationId: `op-${invocationId}`,
      purpose: invocationId === "primary" ? "primary" : "auxiliary",
      selection,
      targetRef: service.freeze(invocationId, selection),
      prompt: { systemText: "", turns: [], tools: [], parameters: {} },
      inputDigest: { algorithm: "sha256" as const, value: "a".repeat(64) },
      sources: [],
      applicationOwner: {
        moduleId: "runtime",
        entityType: "thread",
        entityId: "t",
      },
    });
    const primary = makeRequest("primary");
    const auxiliary = makeRequest("auxiliary");
    const signal = () => new AbortController().signal;
    const [first, duplicate, second] = await Promise.all([
      service.complete(primary, { signal: signal() }),
      service.complete(primary, { signal: signal() }),
      service.complete(auxiliary, { signal: signal() }),
    ]);
    expect(first).toEqual(duplicate);
    expect(second.finish).toBe("completed_empty");
    expect(maximum).toBe(1);
    expect(fetchCount).toBe(2);
  });

  it("does not retry provider 429 or 5xx responses", async () => {
    const persistence = temporaryDatabase();
    let fetchCount = 0;
    const service = createModelService({
      persistence,
      retryDelayMs: 0,
      secrets: {
        resolve: async () => {
          throw new Error("unused");
        },
      },
      fetch: async () => {
        fetchCount++;
        return new Response("unavailable", { status: 503 });
      },
    });
    service.registerModelAdapter({
      id: "openai-chat-completions",
      protocols: ["chat-completions"],
    });
    const context = {
      operationId: "provider",
      actor: { principalId: "test", kind: "runtime" as const },
      receiverAuthority: persistence.authority,
      requiredContract: { name: "model.provider", major: 1 },
    };
    service.putProvider(
      context,
      {
        id: "p",
        typeId: "openai-compatible",
        label: "test",
        revision: "1" as Revision,
        baseUrl: "http://127.0.0.1:9000/v1",
        protocol: "chat-completions",
        models: ["m"],
      },
      [
        {
          id: "m",
          name: "m",
          label: "m",
          protocol: "chat-completions",
          supportsImages: true,
          parameterSchema: { type: "object" },
        },
      ],
    );
    const selection = {
      instanceId: "p",
      modelId: "m",
      adapterId: "openai-chat-completions",
      parameters: {},
    };
    const request = {
      invocationId: "failure",
      operationId: "op-failure",
      purpose: "auxiliary",
      selection,
      targetRef: service.freeze("failure", selection),
      prompt: { systemText: "", turns: [], tools: [], parameters: {} },
      inputDigest: { algorithm: "sha256" as const, value: "b".repeat(64) },
      sources: [],
      applicationOwner: {
        moduleId: "runtime",
        entityType: "thread",
        entityId: "t",
      },
    };
    await expect(
      service.complete(request, { signal: new AbortController().signal }),
    ).rejects.toThrow();
    await expect(
      service.complete(request, { signal: new AbortController().signal }),
    ).rejects.toThrow();
    expect(fetchCount).toBe(1);
  });
});
