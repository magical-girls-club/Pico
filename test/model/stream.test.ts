import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Persistence } from "../../src/contracts/persistence.js";
import type { Revision } from "../../src/contracts/common.js";
import { createModelService } from "../../src/model/service.js";
import { openPersistence } from "../../src/persistence/index.js";

const dirs: string[] = [];
const dbs: Persistence[] = [];
function testPersistence(): Persistence {
  const dir = mkdtempSync(join(tmpdir(), "pico-model-"));
  dirs.push(dir);
  const db = openPersistence({ path: join(dir, "runtime.sqlite") });
  dbs.push(db);
  return db;
}
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe("model streaming transport", () => {
  it("collects only a complete Chat Completions response and suppresses calls on output limit", async () => {
    let mode: "complete" | "limit" = "complete";
    const requests: Array<{
      url: string;
      body: any;
      redirect: RequestRedirect;
    }> = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      requests.push({
        url: String(input),
        body: JSON.parse(String(init?.body)),
        redirect: init?.redirect ?? "follow",
      });
      const events =
        mode === "complete"
          ? [
              { choices: [{ delta: { content: "Hi" } }] },
              {
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: "call-1",
                          function: { name: "echo", arguments: '{"ok":true}' },
                        },
                      ],
                    },
                  },
                ],
              },
              { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
            ]
          : [
              {
                choices: [
                  { delta: { content: "partial" }, finish_reason: "length" },
                ],
              },
            ];
      const wire =
        events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") +
        "data: [DONE]\n\n";
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(wire));
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };
    const persistence = testPersistence();
    const service = createModelService({
      persistence,
      secrets: {
        resolve: async () => {
          throw Error("no credentials configured");
        },
      },
      fetch: fakeFetch,
    });
    service.registerModelAdapter({
      id: "openai-chat-completions",
      protocols: ["chat-completions"],
      parameterSchema: { type: "object", additionalProperties: true },
    });
    const providerContext = {
      operationId: "provider-add",
      actor: { principalId: "test", kind: "runtime" as const },
      receiverAuthority: persistence.authority,
      requiredContract: { name: "model.provider", major: 1 },
    };
    const configured = service.putProvider(
      providerContext,
      {
        id: "local",
        typeId: "openai-compatible",
        label: "Local fake",
        revision: "1" as Revision,
        baseUrl: "http://127.0.0.1:9000/v1",
        protocol: "chat-completions",
        models: ["fake"],
      },
      [
        {
          id: "fake",
          name: "Fake",
          label: "Fake",
          protocol: "chat-completions",
          supportsImages: true,
          parameterSchema: { type: "object" },
        },
      ],
    );
    expect(configured.kind).toBe("committed");
    expect(service.listProviders()[0]?.credentialConfigured).toBe(false);
    expect("credentialRef" in (service.listProviders()[0] ?? {})).toBe(false);
    const selection = {
      instanceId: "local",
      modelId: "fake",
      adapterId: "openai-chat-completions",
      parameters: { model: "attacker", stream: false, messages: [] },
    };
    const request: any = {
      invocationId: "i1",
      operationId: "op1",
      purpose: "primary",
      selection,
      targetRef: service.freeze("i1", selection),
      prompt: {
        systemText: "system",
        turns: [{ kind: "message", role: "user", text: "hello" }],
        tools: [],
        parameters: {},
      },
      inputDigest: { algorithm: "sha256", value: "a".repeat(64) },
      sources: [],
      applicationOwner: {
        moduleId: "runtime",
        entityType: "thread",
        entityId: "t1",
      },
      primaryExecutionId: "e1",
    };
    const complete = await service.complete(request, {
      signal: new AbortController().signal,
    });
    expect(complete.text).toBe("Hi");
    expect(complete.toolCalls).toEqual([
      { callId: "call-1", name: "echo", arguments: { ok: true } },
    ]);
    expect(requests[0]?.url).toBe("http://127.0.0.1:9000/v1/chat/completions");
    expect(requests[0]?.redirect).toBe("error");
    expect(requests[0]?.body.model).toBe("fake");
    expect(requests[0]?.body.stream).toBe(true);
    expect(requests[0]?.body.messages).toHaveLength(2);
    mode = "limit";
    const invocationId = "i2";
    const limited = await service.complete(
      {
        ...request,
        invocationId,
        operationId: "op2",
        targetRef: service.freeze(invocationId, selection),
      },
      { signal: new AbortController().signal },
    );
    expect(limited.finish).toBe("output_limit");
    expect(limited.text).toBe("partial");
    expect(limited.toolCalls).toEqual([]);
  });

  it("rejects duplicate JSON keys in model-generated tool arguments", async () => {
    const persistence = testPersistence();
    const service = createModelService({
      persistence,
      secrets: {
        resolve: async () => {
          throw new Error("unused");
        },
      },
      fetch: async () => {
        const wire =
          [
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call",
                        function: { name: "echo", arguments: '{"x":1,"x":2}' },
                      },
                    ],
                  },
                },
              ],
            },
            { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
          ]
            .map((event) => `data: ${JSON.stringify(event)}\n\n`)
            .join("") + "data: [DONE]\n\n";
        return new Response(wire, { status: 200 });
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
        id: "local",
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
      instanceId: "local",
      modelId: "m",
      adapterId: "openai-chat-completions",
      parameters: {},
    };
    const request: any = {
      invocationId: "duplicate-args",
      operationId: "duplicate-args-op",
      purpose: "primary",
      selection,
      targetRef: service.freeze("duplicate-args", selection),
      prompt: { systemText: "", turns: [], tools: [], parameters: {} },
      inputDigest: { algorithm: "sha256", value: "c".repeat(64) },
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
  });
});
