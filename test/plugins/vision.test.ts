import { describe, expect, it, vi } from "vitest";
import type {
  PluginServices,
  PluginProjectionInput,
} from "../../src/plugins/contracts.js";
import { VisionPlugin } from "../../src/plugins/vision.js";

describe("Vision history projection", () => {
  it("projects image references without writing ownership during a read", async () => {
    const attach = vi.fn();
    const services = {
      persistence: { content: { attach } },
    } as unknown as PluginServices;
    const plugin = new VisionPlugin(services);
    const content = {
      storeId: "runtime",
      contentId: "image-1",
      digest: { algorithm: "sha256", value: "a".repeat(64) },
      mediaType: "image/png",
      byteLength: "1024",
    };
    const value = {
      kind: "pico.multimodal-tool-result",
      version: 1,
      text: "Image: diagram.png",
      images: [
        { type: "image", mimeType: "image/png", name: "diagram.png", content },
      ],
    };
    const input = {
      threadId: "thread-1",
      actor: { kind: "agent", principalId: "assistant" },
      context: {
        viewId: "view-1",
        threadId: "thread-1",
        branchId: "main",
        contextRevision: "1",
        inboxWatermark: "1",
        sources: [],
        units: [
          {
            unitId: "round-1",
            kind: "model_round",
            digest: "round-digest",
            sourceRefs: [],
            body: {
              roundId: "round-1",
              invocationId: "invocation-1",
              closed: true,
              slots: [
                {
                  executionId: "exec-1",
                  callId: "call-1",
                  name: "read_image",
                  arguments: { path: "diagram.png" },
                  outcome: {
                    status: "completed",
                    effectCertainty: "observed",
                    result: {
                      value: {
                        ...value,
                      },
                    },
                  },
                },
              ],
            },
          },
        ],
      },
    } as unknown as PluginProjectionInput;
    const rows = await plugin.runtime.project!(input);
    expect(rows).toHaveLength(1);
    const row = rows[0]! as unknown as {
      toolResultMedia: Array<{
        invocationId: string;
        callId: string;
        media: Array<{ content: typeof content }>;
      }>;
    };
    expect(row.toolResultMedia[0]).toMatchObject({
      invocationId: "invocation-1",
      callId: "call-1",
      notice: "Image: diagram.png",
      media: [
        {
          kind: "image",
          mimeType: "image/png",
          name: "diagram.png",
          content,
        },
      ],
      sources: [{ itemId: "invocation-1/call-1" }],
    });
    expect(attach).not.toHaveBeenCalled();
  });

  it("keeps the newest eight images and marks the result whose image was omitted", async () => {
    const plugin = new VisionPlugin({} as PluginServices);
    const slots = Array.from({ length: 9 }, (_, index) => ({
      callId: `call-${index}`,
      outcome: {
        status: "completed",
        result: {
          value: {
            kind: "pico.multimodal-tool-result",
            version: 1,
            text: `Image ${index}`,
            images: [
              {
                type: "image",
                mimeType: "image/png",
                content: {
                  storeId: "runtime",
                  contentId: `image-${index}`,
                  digest: {
                    algorithm: "sha256",
                    value: String(index).padStart(64, "0"),
                  },
                  mediaType: "image/png",
                  byteLength: "1024",
                },
              },
            ],
          },
        },
      },
    }));
    const input = {
      threadId: "thread-1",
      actor: { kind: "agent", principalId: "assistant" },
      context: {
        viewId: "view-1",
        threadId: "thread-1",
        branchId: "main",
        contextRevision: "1",
        inboxWatermark: "1",
        sources: [],
        units: [
          {
            unitId: "round-1",
            kind: "model_round",
            digest: "unused",
            sourceRefs: [],
            body: { invocationId: "invocation-1", slots },
          },
        ],
      },
    } as unknown as PluginProjectionInput;
    const [projection] = await plugin.runtime.project!(input);
    const media = projection!.toolResultMedia!;
    expect(media.flatMap((item) => item.media)).toHaveLength(8);
    expect(media[0]).toMatchObject({
      callId: "call-0",
      media: [],
      notice: expect.stringContaining("omitted"),
    });
  });

  it("rejects the whole malformed image result instead of projecting a partial reference", async () => {
    const plugin = new VisionPlugin({} as PluginServices);
    const input = {
      threadId: "thread-1",
      actor: { kind: "agent", principalId: "assistant" },
      context: {
        viewId: "view-1",
        threadId: "thread-1",
        branchId: "main",
        contextRevision: "1",
        inboxWatermark: "1",
        sources: [],
        units: [
          {
            unitId: "round-1",
            kind: "model_round",
            digest: "unused",
            sourceRefs: [],
            body: {
              invocationId: "invocation-1",
              slots: [
                {
                  callId: "call-1",
                  outcome: {
                    status: "completed",
                    result: {
                      value: {
                        kind: "pico.multimodal-tool-result",
                        version: 1,
                        text: "bad",
                        images: [
                          {
                            type: "image",
                            mimeType: "image/png",
                            content: "not-a-content-ref",
                          },
                          {
                            type: "image",
                            mimeType: "image/png",
                            content: {
                              storeId: "runtime",
                              contentId: "ok",
                              digest: {
                                algorithm: "sha256",
                                value: "b".repeat(64),
                              },
                              mediaType: "image/png",
                              byteLength: "1024",
                            },
                          },
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        ],
      },
    } as unknown as PluginProjectionInput;
    expect(await plugin.runtime.project!(input)).toEqual([]);
  });
});
