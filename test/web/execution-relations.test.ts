import { describe, expect, it } from "vitest";
import type {
  AssistantPayload,
  CanonicalRecord,
  Execution,
} from "../../src/compat/web-dto.js";
import { modelExecutionGroups } from "../../src/web/model-execution-groups.js";
import { shouldRenderAssistantDraft } from "../../src/web/assistant-draft-handoff.js";

const message: CanonicalRecord = {
  id: "record-random-message",
  threadId: "thread-1",
  seq: 1,
  kind: "message",
  payload: {
    role: "user",
    content: "hello",
    source: "user",
    messageId: "msg-opaque",
  },
  createdAt: "now",
};

const assistant = (recordId: string, executionId: string): CanonicalRecord => ({
  id: recordId,
  threadId: "thread-1",
  seq: 2,
  kind: "assistant",
  payload: {
    executionId,
    content: `answer from ${executionId}`,
    toolCalls: [
      {
        id: "call-opaque",
        executionId: "tool-opaque",
        name: "echo",
        arguments: {},
      },
    ],
    batchId: null,
    projectionThrough: 2,
    usage: null,
    model: "",
  },
  createdAt: "now",
});

const execution = (id: string): Execution => ({
  id,
  threadId: "thread-1",
  batchId: null,
  kind: "model",
  toolName: null,
  arguments: null,
  status: "completed",
  result: "answer",
  error: null,
  createdAt: "now",
  updatedAt: "now",
  projectionThrough: 1,
  assistantSeq: 2,
});

describe("Core and Web execution relations", () => {
  it("associates assistant records by explicit executionId, independent of opaque record ids", () => {
    const records = [
      message,
      assistant("random-record-a", "exec-a"),
      assistant("random-record-b", "exec-b"),
    ];
    const grouped = modelExecutionGroups(records, [
      execution("exec-a"),
      execution("exec-b"),
    ]);
    expect(grouped.groups).toHaveLength(1);
    expect(
      grouped.groups[0]?.variants.map((variant) => [
        variant.execution.id,
        (variant.assistantRecord?.payload as unknown as AssistantPayload)
          .executionId,
      ]),
    ).toEqual([
      ["exec-a", "exec-a"],
      ["exec-b", "exec-b"],
    ]);
  });

  it("recognizes a committed draft by executionId while retaining legacy record-id fallback", () => {
    expect(
      shouldRenderAssistantDraft(
        "exec-a",
        [assistant("random-record-a", "exec-a")],
        2,
      ),
    ).toBe(false);
    const legacy = assistant("legacy:assistant", "");
    delete (legacy.payload as Record<string, unknown>).executionId;
    expect(shouldRenderAssistantDraft("legacy", [legacy], 2)).toBe(false);
  });
});
