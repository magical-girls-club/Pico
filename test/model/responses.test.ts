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
  const dir = mkdtempSync(join(tmpdir(), "pico-model-responses-"));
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

describe("Responses protocol transport", () => {
  it("replays matching opaque state and sends all tool text before tool images", async () => {
    const persistence = temporaryDatabase();
    const owner = {
      moduleId: "runtime",
      entityType: "thread",
      entityId: "thread-1",
    };
    const replayOwner = {
      moduleId: "model",
      entityType: "replay",
      entityId: "prior",
    };
    const image = persistence.content.put(
      owner,
      new Uint8Array([1, 2, 3]),
      "image/png",
      "test image",
      "strong",
    );
    const replay = persistence.content.put(
      replayOwner,
      Buffer.from(
        JSON.stringify({
          type: "reasoning",
          encrypted_content: "opaque-state",
        }),
      ),
      "application/json",
      "test replay",
      "strong",
    );
    let sent: any;
    const fakeFetch: typeof fetch = async (_input, init) => {
      sent = JSON.parse(String(init?.body));
      const callArguments = JSON.stringify({ ok: true });
      const events = [
        {
          type: "response.output_item.added",
          output_index: 2,
          item: {
            type: "function_call",
            call_id: "next",
            name: "continue",
            arguments: "",
          },
        },
        {
          type: "response.function_call_arguments.delta",
          output_index: 2,
          delta: callArguments,
        },
        {
          type: "response.function_call_arguments.done",
          output_index: 2,
          arguments: callArguments,
        },
        {
          type: "response.output_item.done",
          output_index: 2,
          item: {
            type: "function_call",
            call_id: "next",
            name: "continue",
            arguments: callArguments,
          },
        },
        {
          type: "response.completed",
          response: {
            usage: {
              input_tokens: 12,
              output_tokens: 4,
              total_tokens: 16,
              input_tokens_details: { cached_tokens: 3 },
              output_tokens_details: { reasoning_tokens: 2 },
            },
          },
        },
      ];
      const wire = events
        .map((event) => `data: ${JSON.stringify(event)}\n\n`)
        .join("");
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(wire));
            controller.close();
          },
        }),
        { status: 200 },
      );
    };
    const service = createModelService({
      persistence,
      secrets: {
        resolve: async () => {
          throw new Error("unexpected secret lookup");
        },
      },
      fetch: fakeFetch,
    });
    service.registerModelAdapter({
      id: "openai-responses",
      protocols: ["responses"],
      parameterSchema: { type: "object", additionalProperties: true },
    });
    const providerContext = {
      operationId: "provider",
      actor: { principalId: "test", kind: "runtime" as const },
      receiverAuthority: persistence.authority,
      requiredContract: { name: "model.provider", major: 1 },
    };
    service.putProvider(
      providerContext,
      {
        id: "provider",
        typeId: "openai-compatible",
        label: "test",
        revision: "1" as Revision,
        baseUrl: "http://127.0.0.1:9000/v1",
        protocol: "responses",
        models: ["m"],
      },
      [
        {
          id: "m",
          name: "m",
          label: "m",
          protocol: "responses",
          supportsImages: true,
          parameterSchema: { type: "object" },
        },
      ],
    );
    const selection = {
      instanceId: "provider",
      modelId: "m",
      adapterId: "openai-responses",
      parameters: { max_output_tokens: 20 },
    };
    const request = {
      invocationId: "responses-1",
      operationId: "op-1",
      purpose: "primary",
      selection,
      targetRef: service.freeze("responses-1", selection),
      prompt: {
        systemText: "rules",
        turns: [
          {
            kind: "message" as const,
            role: "user" as const,
            text: "continue",
            replay: {
              format: "openai.responses.reasoning.v1",
              modelIdentity: "provider/m",
              content: replay,
              owner: replayOwner,
            },
          },
          {
            kind: "tool_result" as const,
            invocationId: "batch",
            callId: "c1",
            toolName: "read",
            text: "first result",
            media: [
              {
                kind: "image" as const,
                mimeType: "image/png" as const,
                content: image,
              },
            ],
          },
          {
            kind: "tool_result" as const,
            invocationId: "batch",
            callId: "c2",
            toolName: "read",
            text: "second result",
          },
        ],
        tools: [],
        parameters: {},
        cacheScopeRef: "thread:thread-1",
      },
      inputDigest: { algorithm: "sha256" as const, value: "a".repeat(64) },
      sources: [],
      applicationOwner: owner,
      primaryExecutionId: "exec-1",
    };
    const result = await service.complete(request, {
      signal: new AbortController().signal,
    });
    expect(result.toolCalls).toEqual([
      { callId: "next", name: "continue", arguments: { ok: true } },
    ]);
    expect(result.usage).toEqual({
      inputTokens: 12,
      outputTokens: 4,
      totalTokens: 16,
      cachedInputTokens: 3,
      reasoningTokens: 2,
    });
    expect(sent.prompt_cache_key).toBe("thread:thread-1");
    expect(sent.input[1]).toEqual({
      type: "reasoning",
      encrypted_content: "opaque-state",
    });
    expect(
      sent.input
        .filter((item: any) => item.type === "function_call_output")
        .map((item: any) => item.output),
    ).toEqual(["first result", "second result"]);
    expect(sent.input.at(-1).role).toBe("user");
    expect(
      sent.input.findIndex((item: any) => item.type === "function_call_output"),
    ).toBeLessThan(sent.input.length - 1);
    expect(sent.input.at(-1).content[0]).toEqual({
      type: "input_text",
      text: "Images returned by the completed tool calls:",
    });
    expect(sent.input.at(-1).content[1].type).toBe("input_image");
    expect(JSON.stringify(sent)).toContain("opaque-state");
    await service.complete(
      {
        ...request,
        invocationId: "responses-2",
        operationId: "op-2",
        targetRef: service.freeze("responses-2", selection),
      },
      { signal: new AbortController().signal },
    );
    const diagnostics = service.diagnosticsForExecution("exec-1", owner);
    expect(diagnostics).toHaveLength(2);
    expect((diagnostics[0] as any).attempts[0].providerRequest.model).toBe("m");
  });

  it("rejects incomplete and malformed Responses streams without returning tool calls", async () => {
    const persistence = temporaryDatabase();
    const service = createModelService({
      persistence,
      secrets: {
        resolve: async () => {
          throw new Error("unused");
        },
      },
      fetch: async () => new Response("data: {bad json}\n\n", { status: 200 }),
    });
    service.registerModelAdapter({
      id: "openai-responses",
      protocols: ["responses"],
    });
    const providerContext = {
      operationId: "provider",
      actor: { principalId: "test", kind: "runtime" as const },
      receiverAuthority: persistence.authority,
      requiredContract: { name: "model.provider", major: 1 },
    };
    service.putProvider(
      providerContext,
      {
        id: "provider",
        typeId: "openai-compatible",
        label: "test",
        revision: "1" as Revision,
        baseUrl: "http://127.0.0.1:9000/v1",
        protocol: "responses",
        models: ["m"],
      },
      [
        {
          id: "m",
          name: "m",
          label: "m",
          protocol: "responses",
          supportsImages: true,
          parameterSchema: { type: "object" },
        },
      ],
    );
    const selection = {
      instanceId: "provider",
      modelId: "m",
      adapterId: "openai-responses",
      parameters: {},
    };
    const request: any = {
      invocationId: "bad",
      operationId: "bad-op",
      purpose: "primary",
      selection,
      targetRef: service.freeze("bad", selection),
      prompt: { systemText: "", turns: [], tools: [], parameters: {} },
      inputDigest: { algorithm: "sha256", value: "b".repeat(64) },
      sources: [],
      applicationOwner: {
        moduleId: "runtime",
        entityType: "thread",
        entityId: "thread-1",
      },
    };
    await expect(
      service.complete(request, { signal: new AbortController().signal }),
    ).rejects.toThrow();
  });
});
