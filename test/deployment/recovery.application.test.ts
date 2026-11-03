import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApplication } from "../../src/application/index.js";
import type { ActorRef, CommandContext } from "../../src/contracts/common.js";
import { digestJson } from "../../src/codec/digest.js";
import {
  backupNewStateRoot,
  restoreNewStateRoot,
} from "../../src/persistence/offline-recovery.js";
import type { PluginRuntime } from "../../src/plugins/contracts.js";
import type { JsonObject } from "../../src/contracts/common.js";
import { SQLitePersistence } from "../../src/persistence/index.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function context(
  app: Awaited<ReturnType<typeof createApplication>>,
  operationId: string,
  actor: ActorRef = { kind: "user", principalId: "recovery-test-user" },
): CommandContext {
  return {
    operationId,
    actor,
    receiverAuthority: app.persistence.authority,
    requiredContract: { name: "pico.application", major: 1 },
  };
}
function fakeProviderResponse() {
  return new Response(
    `data: ${JSON.stringify({ id: "recovery-fake-response", choices: [{ index: 0, finish_reason: "stop", delta: { content: "recovered safely" } }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })}\n\ndata: [DONE]\n\n`,
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}
function toolCallResponse(toolName: string) {
  const events = [
    {
      id: "snapshot-tool-response",
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "snapshot-call",
                type: "function",
                function: { name: toolName, arguments: "{}" },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    },
    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
  ];
  return new Response(
    `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`,
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}
function addProvider(
  app: Awaited<ReturnType<typeof createApplication>>,
  id: string,
) {
  const saved = app.models.putProvider(
    context(app, `${id}-provider`),
    {
      id,
      typeId: "openai-compatible",
      label: "Recovery fixture",
      revision: "0",
      baseUrl: "http://recovery-fixture.invalid/v1",
      protocol: "chat-completions",
      models: ["fixture-model"],
    },
    [
      {
        id: "fixture-model",
        name: "Fixture Model",
        label: "Fixture Model",
        protocol: "chat-completions",
        supportsImages: false,
        parameterSchema: { type: "object", properties: {} },
      },
    ],
  );
  if (saved.kind !== "committed") throw new Error(JSON.stringify(saved));
  const selection = {
    instanceId: id,
    modelId: "fixture-model",
    adapterId: "openai-chat-completions",
    parameters: {},
  };
  app.models.resolve(selection);
  return selection;
}
async function waitUntil(predicate: () => boolean, message: string) {
  const deadline = Date.now() + 4_000;
  while (!predicate() && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 10));
  expect(predicate(), message).toBe(true);
}

describe("Application startup after offline restore", () => {
  it("isolates requested Threads before recovery and allows only explicit continuation", async () => {
    const base = mkdtempSync(join(tmpdir(), "pico-application-recovery-"));
    roots.push(base);
    const source = join(base, "source"),
      backup = join(base, "backup"),
      restored = join(base, "restored");
    let modelCalls = 0;
    const fetchFake: typeof fetch = async () => {
      modelCalls++;
      return fakeProviderResponse();
    };
    const first = await createApplication({
      dataDirectory: source,
      fetch: fetchFake,
    });
    const oldAuthority = first.persistence.authority;
    const selection = addProvider(first, "recovery-provider");
    const created = first.runtime.create(
      context(first, "create-requested", {
        kind: "user",
        principalId: "recovery-test-user",
      }),
      {
        threadId: "requested-paused-thread",
        title: "Pending message",
        modelSelection: selection,
      },
    );
    expect(created.kind).toBe("committed");
    expect(
      first.runtime.pause(
        context(first, "pause-before-message"),
        "requested-paused-thread",
      ).kind,
    ).toBe("committed");
    expect(
      first.runtime.submit(context(first, "submit-while-paused"), {
        threadId: "requested-paused-thread",
        messageId: "pending-message",
        text: "Do not send before explicit continue",
        origin: { kind: "user" },
      }).kind,
    ).toBe("committed");
    expect(first.runtime.inboxPendingIds("requested-paused-thread")).toEqual([
      "pending-message",
    ]);
    const oldCursor = first.persistence.notificationCursor();
    await first.close();

    const manifest = backupNewStateRoot({
      sourceRoot: source,
      destination: backup,
    });
    expect(manifest.backupDigest).toBeTruthy();
    const restoredReceipt = restoreNewStateRoot({
      backupDirectory: backup,
      destinationRoot: restored,
    });
    const restarted = await createApplication({
      dataDirectory: restored,
      fetch: fetchFake,
    });
    try {
      const newCursor = restarted.persistence.notificationCursor();
      expect(restarted.persistence.authority.installationId).toBe(
        oldAuthority.installationId,
      );
      expect(restarted.persistence.authority.recoveryEpoch).toBe(
        restoredReceipt.recoveryEpoch,
      );
      expect(newCursor.journalId).toBe(restoredReceipt.journalId);
      expect(newCursor.journalId).not.toBe(oldCursor.journalId);
      expect(restarted.persistence.notifications(oldCursor)).toMatchObject({
        kind: "resync_required",
        reasonCode: "journal_changed",
      });
      expect(restarted.runtime.get("requested-paused-thread")).toMatchObject({
        kind: "found",
        value: { displayState: "paused" },
      });
      expect(
        restarted.runtime.inboxPendingIds("requested-paused-thread"),
      ).toEqual(["pending-message"]);
      const restoredThread = restarted.persistence
        .owner("runtime")
        .get<any>("thread/requested-paused-thread")!.value;
      expect(restoredThread).toMatchObject({ paused: true, requested: false });
      expect(restoredThread.blockers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ reasonCode: "thread.restored_paused" }),
        ]),
      );
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(modelCalls).toBe(0);

      expect(
        restarted.runtime.continue(
          context(restarted, "explicit-continue"),
          "requested-paused-thread",
        ).kind,
      ).toBe("committed");
      await waitUntil(
        () =>
          restarted.runtime
            .history("requested-paused-thread")
            .some((item) => item.kind === "assistant"),
        "explicitly continued Thread should run",
      );
      expect(modelCalls).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 80));
      const callsBeforeNewThread = modelCalls;

      const newer = restarted.runtime.create(
        context(restarted, "create-after-restore"),
        {
          threadId: "new-thread-after-restore",
          title: "New Thread",
          modelSelection: selection,
        },
      );
      expect(newer.kind).toBe("committed");
      expect(
        restarted.runtime.submit(context(restarted, "submit-new-thread"), {
          threadId: "new-thread-after-restore",
          messageId: "new-message",
          text: "A new Thread works",
          origin: { kind: "user" },
        }).kind,
      ).toBe("committed");
      await waitUntil(
        () =>
          restarted.runtime
            .history("new-thread-after-restore")
            .some((item) => item.kind === "assistant"),
        "new Thread should work after restore",
      );
      expect(modelCalls).toBeGreaterThan(callsBeforeNewThread);
    } finally {
      await restarted.close();
    }

    const markerPath = join(restored, ".pico-recovery-required.json");
    expect(existsSync(markerPath)).toBe(true);
    rmSync(markerPath);
    await expect(
      createApplication({ dataDirectory: restored, fetch: fetchFake }),
    ).rejects.toThrow("recovery.marker_database_mismatch");
  });

  it("quarantines a settled batch with an unknown tool effect instead of replaying it", async () => {
    const base = mkdtempSync(
      join(tmpdir(), "pico-application-recovery-batch-"),
    );
    roots.push(base);
    const source = join(base, "source"),
      backup = join(base, "backup"),
      restored = join(base, "restored");
    let modelCalls = 0,
      handlerCalls = 0,
      handlerStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      handlerStarted = resolve;
    });
    const app = await createApplication({
      dataDirectory: source,
      fetch: async () => {
        modelCalls++;
        return toolCallResponse("snapshot_stall");
      },
    });
    const toolOwner = {
      moduleId: "pico.recovery-fixture",
      entityType: "plugin",
      entityId: "pico.recovery-fixture",
    };
    const inputSchema: JsonObject = {
      type: "object",
      properties: {},
      additionalProperties: false,
    };
    const plugin: PluginRuntime = {
      manifest: {
        pluginId: "pico.recovery-fixture",
        pluginVersion: "1.0.0",
        hostApi: { name: "pico.plugin-host", major: 1 },
        entrypoints: { runtime: "builtin:recovery-fixture" },
        capabilities: [],
        stateSchemas: [],
        tools: [
          {
            descriptor: {
              toolId: "pico.recovery-fixture.snapshot_stall",
              owner: toolOwner,
              name: "snapshot_stall",
              description:
                "Hold a fake effect until shutdown for a recovery fixture.",
              inputSchema,
              schema: {
                owner: toolOwner,
                schemaId: "snapshot_stall.v1",
                revision: "1" as any,
                dialect: "json-schema-draft-07",
                digest: digestJson(inputSchema),
              },
              source: "runtime",
              target: { kind: "runtime", handlerId: "snapshot_stall" },
              resultMaxBytes: 1024,
              runWithinMs: 30_000,
            },
            modelVisibleByDefault: true,
          },
        ],
      },
      toolHandlers: {
        snapshot_stall: async (_call, signal) => {
          handlerCalls++;
          handlerStarted();
          return await new Promise((resolve) => {
            const interrupted = () =>
              resolve({
                status: "interrupted",
                reason: "fixture shutdown",
                effectCertainty: "unknown",
              } as const);
            if (signal.aborted) interrupted();
            else signal.addEventListener("abort", interrupted, { once: true });
          });
        },
      },
    };
    try {
      await app.plugins.register(plugin);
      const selection = addProvider(app, "recovery-batch-provider");
      expect(
        app.runtime.create(context(app, "create-batch-thread"), {
          threadId: "snapshot-batch-thread",
          title: "Snapshot batch",
          modelSelection: selection,
        }).kind,
      ).toBe("committed");
      expect(
        app.runtime.submit(context(app, "submit-batch-thread"), {
          threadId: "snapshot-batch-thread",
          messageId: "batch-trigger",
          text: "Call the fixture tool",
          origin: { kind: "user" },
        }).kind,
      ).toBe("committed");
      await started;
      expect(modelCalls).toBe(1);
      expect(handlerCalls).toBe(1);
      expect(
        app.runtime.pause(
          context(app, "pause-batch-thread"),
          "snapshot-batch-thread",
        ).kind,
      ).toBe("committed");
      await app.close();

      const snapshotStore = new SQLitePersistence({
        path: join(source, "runtime.sqlite"),
      });
      const saved = snapshotStore
        .owner("runtime")
        .get<any>("thread/snapshot-batch-thread")!.value;
      expect(saved.batch?.status).toBe("settled");
      expect(
        saved.batch?.outcomes[saved.batch.calls[0].executionId],
      ).toMatchObject({ status: "interrupted", effectCertainty: "unknown" });
      snapshotStore.close();

      backupNewStateRoot({ sourceRoot: source, destination: backup });
      restoreNewStateRoot({
        backupDirectory: backup,
        destinationRoot: restored,
      });
      let restartedModelCalls = 0;
      const restarted = await createApplication({
        dataDirectory: restored,
        fetch: async () => {
          restartedModelCalls++;
          return fakeProviderResponse();
        },
      });
      try {
        const quarantined = restarted.persistence
          .owner("runtime")
          .get<any>("thread/snapshot-batch-thread")!.value;
        expect(quarantined).toMatchObject({
          paused: true,
          requested: false,
          batch: { status: "unknown" },
        });
        expect(quarantined.blockers).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              reasonCode: "tool.snapshot_effect_unknown",
            }),
          ]),
        );
        expect(
          quarantined.batch.outcomes[quarantined.batch.calls[0].executionId],
        ).toMatchObject({ effectCertainty: "unknown" });
        await new Promise((resolve) => setTimeout(resolve, 80));
        expect(restartedModelCalls).toBe(0);
        expect(handlerCalls).toBe(1);
        restarted.runtime.continue(
          context(restarted, "continue-unknown-batch"),
          "snapshot-batch-thread",
        );
        await new Promise((resolve) => setTimeout(resolve, 80));
        expect(restartedModelCalls).toBe(0);
        expect(handlerCalls).toBe(1);
      } finally {
        await restarted.close();
      }
    } finally {
      // close is idempotent and also releases the fake handler if setup failed.
      await app.close();
    }
  });
});
