import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { Persistence } from "../../src/contracts/persistence.js";
import type { Digest, ThreadId } from "../../src/contracts/common.js";
import type { ModelPrompt, ModelSelection } from "../../src/contracts/model.js";
import { openPersistence } from "../../src/persistence/index.js";
import { ContextAccounting } from "../../src/context/accounting.js";

const directories: string[] = [];
const databases: Persistence[] = [];
function temporaryDatabase(): Persistence {
  const directory = mkdtempSync(join(tmpdir(), "pico-context-accounting-"));
  directories.push(directory);
  const database = openPersistence({ path: join(directory, "runtime.sqlite") });
  databases.push(database);
  return database;
}
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

const threadId = "accounting-thread" as ThreadId;
const selection: ModelSelection = {
  instanceId: "provider",
  modelId: "model",
  adapterId: "responses",
  parameters: { temperature: 0 },
};
const makeDigest = (value: unknown): Digest => ({
  algorithm: "sha256",
  value: createHash("sha256").update(JSON.stringify(value)).digest("hex"),
});
const prompt: ModelPrompt = {
  systemText: "stable system",
  turns: [{ kind: "message", role: "user", text: "hello" }],
  tools: [
    {
      name: "search",
      description: "Search",
      inputSchema: { type: "object" },
      definitionDigest: makeDigest("tool"),
    },
  ],
  parameters: selection.parameters,
  cacheScopeRef: `thread:${threadId}`,
};
const layout = [{ unitId: "unit-1", digest: "content-1" }];
const inputDigest = makeDigest({ prompt, layout, selection });

describe("context usage accounting", () => {
  it("uses only an exactly matching provider observation and does not invent cache usage", () => {
    const persistence = temporaryDatabase();
    const accounting = new ContextAccounting(persistence);
    accounting.observe({
      threadId,
      invocationId: "primary-1",
      purpose: "primary",
      selection,
      adapterId: selection.adapterId,
      prompt,
      inputDigest,
      contextRevision: "1",
      unitLayout: layout,
      sources: [],
      usage: { inputTokens: 52, outputTokens: 7 },
    });

    const exact = accounting.view({
      threadId,
      selection,
      adapterId: selection.adapterId,
      prompt,
      inputDigest,
      unitLayout: layout,
    });
    expect(exact.basis).toBe("recent_request");
    expect(exact.measurement).toMatchObject({
      source: "provider",
      inputTokens: 52,
      outputTokens: 7,
    });
    expect(exact.measurement.cachedInputTokens).toBeUndefined();
    expect(exact.measurement.cacheWriteTokens).toBeUndefined();

    const changedHeader = { ...prompt, systemText: "changed system" };
    const stale = accounting.view({
      threadId,
      selection,
      adapterId: selection.adapterId,
      prompt: changedHeader,
      inputDigest: makeDigest({ changedHeader }),
      unitLayout: layout,
    });
    expect(stale.basis).toBe("estimate");
    expect(stale.measurement.source).toBe("estimate");
  });

  it("derives an appended segment only when the exact header, projection, selection, and unit prefix match", () => {
    const persistence = temporaryDatabase();
    const accounting = new ContextAccounting(persistence);
    const projectionDigest = makeDigest({
      system: "stable",
      contributions: [],
    });
    accounting.observe({
      threadId,
      invocationId: "primary-1",
      purpose: "primary",
      selection,
      adapterId: selection.adapterId,
      prompt,
      inputDigest,
      contextRevision: "1",
      projectionDigest,
      unitLayout: layout,
      sources: [],
      usage: { inputTokens: 52 },
    });
    const appendedPrompt: ModelPrompt = {
      ...prompt,
      turns: [
        ...prompt.turns,
        { kind: "message", role: "user", text: "new tail" },
      ],
    };
    const appendedLayout = [
      ...layout,
      { unitId: "unit-2", digest: "content-2" },
    ];
    accounting.observe({
      threadId,
      invocationId: "primary-2",
      purpose: "primary",
      selection,
      adapterId: selection.adapterId,
      prompt: appendedPrompt,
      inputDigest: makeDigest({ appendedPrompt, appendedLayout }),
      contextRevision: "2",
      projectionDigest,
      unitLayout: appendedLayout,
      sources: [],
      usage: { inputTokens: 71 },
    });
    expect(
      accounting.latest(threadId),
      JSON.stringify(
        persistence
          .owner("context-accounting")
          .get<any>(`observation/${threadId}/primary`)?.value,
      ),
    ).toMatchObject({
      basis: "recent_request",
      appendedSegmentTokens: 19,
      promptTokens: 71,
    });

    const changedHeader: ModelPrompt = {
      ...appendedPrompt,
      systemText: "new system",
    };
    accounting.observe({
      threadId,
      invocationId: "primary-3",
      purpose: "primary",
      selection,
      adapterId: selection.adapterId,
      prompt: changedHeader,
      inputDigest: makeDigest(changedHeader),
      contextRevision: "3",
      projectionDigest,
      unitLayout: [
        ...appendedLayout,
        { unitId: "unit-3", digest: "content-3" },
      ],
      sources: [],
      usage: { inputTokens: 80 },
    });
    expect(accounting.latest(threadId).appendedSegmentTokens).toBeUndefined();
  });

  it("returns unknown for image and replay prompts when no exact provider observation exists", () => {
    const accounting = new ContextAccounting(temporaryDatabase());
    const imagePrompt: ModelPrompt = {
      ...prompt,
      turns: [
        {
          kind: "message",
          role: "user",
          text: "describe",
          media: [
            {
              kind: "image",
              mimeType: "image/png",
              content: {
                storeId: "s",
                contentId: "c",
                digest: makeDigest("image"),
                mediaType: "image/png",
                byteLength: "1" as never,
              },
            },
          ],
        },
      ],
    };
    const image = accounting.view({
      threadId,
      selection,
      adapterId: selection.adapterId,
      prompt: imagePrompt,
      inputDigest: makeDigest(imagePrompt),
      unitLayout: layout,
    });
    expect(image.basis).toBe("unknown");
    expect(image.measurement.reason).toContain("image_or_replay");

    const replayPrompt: ModelPrompt = {
      ...prompt,
      turns: [
        {
          kind: "message",
          role: "assistant",
          text: "opaque",
          replay: {
            format: "opaque",
            modelIdentity: "model",
            content: {
              storeId: "s",
              contentId: "r",
              digest: makeDigest("replay"),
              mediaType: "application/json",
              byteLength: "1" as never,
            },
            owner: { moduleId: "model", entityType: "replay", entityId: "r" },
          },
        },
      ],
    };
    const replay = accounting.view({
      threadId,
      selection,
      adapterId: selection.adapterId,
      prompt: replayPrompt,
      inputDigest: makeDigest(replayPrompt),
      unitLayout: layout,
    });
    expect(replay.basis).toBe("unknown");
    expect(replay.measurement.reason).toContain("image_or_replay");
  });

  it("keeps only bounded metadata and never stores prompt text", () => {
    const persistence = temporaryDatabase();
    let now = Date.parse("2026-11-03T00:00:00.000Z");
    const accounting = new ContextAccounting(persistence, {
      capacity: 1,
      ttlMs: 1_000,
      now: () => now,
    });
    accounting.observe({
      threadId,
      invocationId: "primary-1",
      purpose: "primary",
      selection,
      adapterId: selection.adapterId,
      prompt,
      inputDigest,
      contextRevision: "1",
      unitLayout: layout,
      sources: [],
      usage: {},
    });
    const stored = persistence
      .owner("context-accounting")
      .get<any>(`observation/${threadId}/primary`)?.value;
    expect(JSON.stringify(stored)).not.toContain("hello");

    accounting.observe({
      threadId: "second-thread" as ThreadId,
      invocationId: "primary-2",
      purpose: "primary",
      selection,
      adapterId: selection.adapterId,
      prompt,
      inputDigest,
      contextRevision: "1",
      unitLayout: layout,
      sources: [],
      usage: {},
    });
    expect(
      persistence.owner("context-accounting").list("observation/"),
    ).toHaveLength(1);
    now += 2_000;
    expect(
      accounting.latest("second-thread" as ThreadId).measurement.source,
    ).toBe("unknown");
  });
});
