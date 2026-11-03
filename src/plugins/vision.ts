import type { ContentRef, SourceRef } from "../contracts/common.js";
import type { PromptImage } from "../contracts/model.js";
import { digestJson } from "../codec/digest.js";
import type {
  PluginProjectionContribution,
  PluginProjectionInput,
  PluginRuntime,
  PluginServices,
} from "./contracts.js";

const pluginId = "pico.vision";
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_IMAGES = 8;
const MAX_TOTAL_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_TEXT_LENGTH = 64 * 1024;

type ImageValue = {
  kind: "pico.multimodal-tool-result";
  version: 1;
  text: string;
  images: Array<{
    type: "image";
    mimeType: PromptImage["mimeType"];
    name?: string;
    content: ContentRef;
  }>;
};
type Candidate = {
  invocationId: string;
  callId: string;
  images: PromptImage[];
  source: SourceRef;
  notice: string;
  omitted: boolean;
};

const threadOwner = (threadId: string) => ({
  moduleId: "runtime",
  entityType: "thread",
  entityId: threadId,
});
const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));
function isContentRef(value: unknown, mimeType: string): value is ContentRef {
  if (!isRecord(value) || !isRecord(value.digest)) return false;
  return (
    typeof value.storeId === "string" &&
    value.storeId.length > 0 &&
    typeof value.contentId === "string" &&
    value.contentId.length > 0 &&
    value.digest.algorithm === "sha256" &&
    typeof value.digest.value === "string" &&
    /^[a-f0-9]{64}$/.test(value.digest.value) &&
    value.mediaType === mimeType &&
    typeof value.byteLength === "string" &&
    /^\d+$/.test(value.byteLength) &&
    Number(value.byteLength) > 0 &&
    Number(value.byteLength) <= MAX_IMAGE_BYTES
  );
}
function isImageValue(value: unknown): value is ImageValue {
  if (!isRecord(value) || !Array.isArray(value.images)) return false;
  if (
    Object.keys(value).some(
      (key) => !["kind", "version", "text", "images"].includes(key),
    ) ||
    value.kind !== "pico.multimodal-tool-result" ||
    value.version !== 1 ||
    typeof value.text !== "string" ||
    value.text.length > MAX_TEXT_LENGTH ||
    value.images.length < 1 ||
    value.images.length > MAX_IMAGES
  )
    return false;
  let bytes = 0;
  return value.images.every((raw) => {
    if (
      !isRecord(raw) ||
      Object.keys(raw).some(
        (key) => !["type", "mimeType", "name", "content"].includes(key),
      )
    )
      return false;
    const mimeType = raw.mimeType;
    if (
      raw.type !== "image" ||
      !["image/png", "image/jpeg", "image/webp"].includes(String(mimeType)) ||
      (raw.name !== undefined &&
        (typeof raw.name !== "string" || raw.name.length > 200)) ||
      !isContentRef(raw.content, String(mimeType))
    )
      return false;
    bytes += Number(raw.content.byteLength);
    return bytes <= MAX_TOTAL_IMAGE_BYTES;
  });
}

/** Projects committed image result references; ownership is retained by the result receipt transaction. */
export class VisionPlugin {
  readonly runtime: PluginRuntime;
  constructor(_services: PluginServices) {
    this.runtime = {
      manifest: {
        pluginId,
        pluginVersion: "1.0.0",
        hostApi: { name: "pico.plugin-host", major: 1 },
        entrypoints: { runtime: "builtin:vision" },
        capabilities: ["context.read"],
        stateSchemas: [],
        projectionPriority: 90,
      },
      project: (input) => this.project(input),
    };
  }

  private project(
    input: PluginProjectionInput,
  ): PluginProjectionContribution[] {
    const candidates: Candidate[] = [];
    for (const unit of input.context.units) {
      if (unit.kind !== "model_round") continue;
      const body = unit.body as Record<string, unknown>;
      if (typeof body.invocationId !== "string" || !Array.isArray(body.slots))
        continue;
      for (const raw of body.slots) {
        if (
          !isRecord(raw) ||
          typeof raw.callId !== "string" ||
          !isRecord(raw.outcome)
        )
          continue;
        const outcome = raw.outcome;
        if (outcome.status !== "completed" || !isRecord(outcome.result))
          continue;
        const value = outcome.result.value;
        if (!isImageValue(value)) continue;
        const images: PromptImage[] = value.images.map((item) => ({
          kind: "image",
          mimeType: item.mimeType,
          ...(item.name ? { name: item.name } : {}),
          content: {
            storeId: item.content.storeId,
            contentId: item.content.contentId,
            digest: { algorithm: "sha256", value: item.content.digest.value },
            mediaType: item.content.mediaType,
            byteLength: item.content.byteLength,
          },
        }));
        candidates.push({
          invocationId: body.invocationId,
          callId: raw.callId,
          images,
          source: {
            owner: threadOwner(input.threadId),
            itemId: `${body.invocationId}/${raw.callId}`,
            digest: digestJson(value),
          },
          notice: value.text,
          omitted: false,
        });
      }
    }

    let totalBytes = 0;
    let selectedCount = 0;
    const selected = new Set<string>();
    for (
      let candidateIndex = candidates.length - 1;
      candidateIndex >= 0;
      candidateIndex--
    ) {
      const candidate = candidates[candidateIndex]!;
      for (
        let imageIndex = candidate.images.length - 1;
        imageIndex >= 0;
        imageIndex--
      ) {
        const image = candidate.images[imageIndex]!;
        const bytes = Number(image.content.byteLength);
        if (
          selectedCount < MAX_IMAGES &&
          totalBytes + bytes <= MAX_TOTAL_IMAGE_BYTES
        ) {
          selected.add(`${candidateIndex}:${imageIndex}`);
          selectedCount++;
          totalBytes += bytes;
        } else candidate.omitted = true;
      }
    }

    const toolResultMedia = candidates.flatMap((candidate, candidateIndex) => {
      const media = candidate.images.filter((_image, imageIndex) =>
        selected.has(`${candidateIndex}:${imageIndex}`),
      );
      if (!media.length && !candidate.omitted) return [];
      return [
        {
          invocationId: candidate.invocationId,
          callId: candidate.callId,
          media,
          notice: candidate.omitted
            ? `${candidate.notice}\nSome images were omitted because this request reached its image budget.`
            : candidate.notice,
          sources: [candidate.source],
        },
      ];
    });
    if (!toolResultMedia.length) return [];
    return [
      {
        owner: pluginId,
        placement: "after_history",
        text: "",
        sources: toolResultMedia.flatMap((item) => item.sources ?? []),
        toolResultMedia,
      },
    ];
  }
}
