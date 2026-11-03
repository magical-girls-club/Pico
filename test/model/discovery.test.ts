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
  const dir = mkdtempSync(join(tmpdir(), "pico-model-discovery-"));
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

function providerContext(persistence: Persistence) {
  return {
    operationId: "provider-add",
    actor: { principalId: "test", kind: "runtime" as const },
    receiverAuthority: persistence.authority,
    requiredContract: { name: "model.provider", major: 1 },
  };
}

describe("bounded provider discovery", () => {
  it("cancels a response as soon as its byte budget is exceeded", async () => {
    const persistence = temporaryDatabase();
    let cancelled = false;
    const service = createModelService({
      persistence,
      secrets: {
        resolve: async () => {
          throw new Error("unused");
        },
      },
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(600_000));
              controller.enqueue(new Uint8Array(600_000));
            },
            cancel() {
              cancelled = true;
            },
          }),
          { status: 200 },
        ),
    });
    service.putProvider(
      providerContext(persistence),
      {
        id: "plain",
        typeId: "openai-compatible",
        label: "plain",
        revision: "1" as Revision,
        baseUrl: "http://127.0.0.1:9000/v1",
        protocol: "chat-completions",
        models: [],
      },
      [],
    );
    await expect(
      service.discoverModels(
        { ...providerContext(persistence), operationId: "discover-overflow" },
        "plain",
      ),
    ).rejects.toThrow();
    expect(cancelled).toBe(true);
    expect(service.getProvider("plain")?.revision).toBe("1");
  });

  it("rejects duplicate object keys from the discovery endpoint", async () => {
    const persistence = temporaryDatabase();
    const service = createModelService({
      persistence,
      secrets: {
        resolve: async () => {
          throw new Error("unused");
        },
      },
      fetch: async () => new Response('{"data":[],"data":[]}', { status: 200 }),
    });
    service.putProvider(
      providerContext(persistence),
      {
        id: "plain",
        typeId: "openai-compatible",
        label: "plain",
        revision: "1" as Revision,
        baseUrl: "http://127.0.0.1:9000/v1",
        protocol: "chat-completions",
        models: [],
      },
      [],
    );
    await expect(
      service.discoverModels(
        {
          ...providerContext(persistence),
          operationId: "discover-duplicate-key",
        },
        "plain",
      ),
    ).rejects.toThrow();
    expect(service.getProvider("plain")?.revision).toBe("1");
  });
});
