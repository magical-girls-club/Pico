import type { DraftEvent } from "../contracts/model.js";
import { sha256 } from "../codec/digest.js";
import { counter } from "../codec/id.js";
interface Chunk {
  start: string;
  end: string;
  text: string;
  digest: string;
}
interface Stream {
  threadId: string;
  executionId: string;
  invocationId: string;
  attemptId: string;
  streamId: string;
  chunks: Chunk[];
  availableFrom: string;
  end: string;
  bytes: number;
  complete: boolean;
  touched: number;
}
/** Ephemeral bounded transport cache. It never advances the durable notification cursor. */
export class DraftBuffer {
  private readonly streams = new Map<string, Stream>();
  private bytes = 0;
  constructor(
    private readonly now = Date.now,
    private readonly maximumBytes = 8 * 1024 * 1024,
    private readonly streamBytes = 1024 * 1024,
    private readonly ttlMs = 5 * 60_000,
  ) {}
  add(threadId: string, executionId: string, event: DraftEvent): void {
    this.prune();
    const key = `${threadId}/${executionId}`;
    let stream = this.streams.get(key);
    if (
      !stream ||
      stream.streamId !== event.streamId ||
      stream.attemptId !== event.attemptId ||
      stream.invocationId !== event.invocationId
    ) {
      if (stream) this.bytes -= stream.bytes;
      stream = {
        threadId,
        executionId,
        invocationId: event.invocationId,
        attemptId: event.attemptId,
        streamId: event.streamId,
        chunks: [],
        availableFrom: event.start,
        end: event.start,
        bytes: 0,
        complete: false,
        touched: this.now(),
      };
      this.streams.set(key, stream);
    }
    if (event.kind === "terminal") {
      stream.complete = true;
      stream.touched = this.now();
      return;
    }
    if (event.kind !== "text") return; // Reasoning/tool previews have separate lanes, not the assistant-text resume offset.
    counter(event.start);
    counter(event.end);
    if (BigInt(event.end) - BigInt(event.start) !== BigInt(event.text.length))
      return;
    if (event.start !== stream.end) {
      if (
        stream.chunks.some(
          (c) =>
            c.start === event.start &&
            c.end === event.end &&
            c.text === event.text,
        )
      )
        return;
      this.bytes -= stream.bytes;
      stream.chunks = [];
      stream.bytes = 0;
      stream.availableFrom = event.start;
    }
    const size = Buffer.byteLength(event.text);
    stream.chunks.push({
      start: event.start,
      end: event.end,
      text: event.text,
      digest: sha256(event.text).value,
    });
    stream.bytes += size;
    this.bytes += size;
    stream.end = event.end;
    stream.touched = this.now();
    while (stream.bytes > this.streamBytes && stream.chunks.length) {
      const first = stream.chunks.shift()!;
      const n = Buffer.byteLength(first.text);
      stream.bytes -= n;
      this.bytes -= n;
      stream.availableFrom = first.end;
    }
    this.prune();
  }
  read(
    threadId: string,
    executionId: string,
    input: {
      invocationId?: string;
      attemptId?: string;
      streamId?: string;
      from: string;
      maxUnits: number;
    },
  ): unknown {
    this.prune();
    const stream = this.streams.get(`${threadId}/${executionId}`);
    if (!stream)
      return { kind: "unavailable", reasonCode: "draft_not_retained" };
    const from = BigInt(counter(input.from));
    const meta = {
      streamId: stream.streamId,
      invocationId: stream.invocationId,
      attemptId: stream.attemptId,
      unit: "utf16",
    };
    if (
      (input.invocationId && input.invocationId !== stream.invocationId) ||
      (input.attemptId && input.attemptId !== stream.attemptId) ||
      (input.streamId && input.streamId !== stream.streamId)
    )
      return {
        kind: "unavailable",
        reasonCode: "draft_identity_changed",
        ...meta,
      };
    if (from < BigInt(stream.availableFrom) || from > BigInt(stream.end))
      return {
        kind: "gap",
        ...meta,
        availableFrom: stream.availableFrom,
        availableEnd: stream.end,
      };
    let remaining = Math.min(65536, Math.max(1, input.maxUnits));
    let end = from;
    const chunks: Chunk[] = [];
    for (const chunk of stream.chunks) {
      if (BigInt(chunk.end) <= from) continue;
      if (remaining === 0) break;
      const begin =
        from > BigInt(chunk.start) ? Number(from - BigInt(chunk.start)) : 0;
      const text = chunk.text.slice(begin, begin + remaining);
      const start = BigInt(chunk.start) + BigInt(begin);
      end = start + BigInt(text.length);
      chunks.push({
        start: String(start),
        end: String(end),
        text,
        digest: sha256(text).value,
      });
      remaining -= text.length;
    }
    return {
      kind: "chunks",
      ...meta,
      chunks,
      nextOffset: String(end),
      complete: stream.complete && end === BigInt(stream.end),
    };
  }
  prune(): void {
    for (const [key, stream] of this.streams)
      if (stream.touched < this.now() - this.ttlMs) {
        this.bytes -= stream.bytes;
        this.streams.delete(key);
      }
    while (this.bytes > this.maximumBytes || this.streams.size > 128) {
      const first = this.streams.keys().next().value;
      if (first === undefined) break;
      this.bytes -= this.streams.get(first)!.bytes;
      this.streams.delete(first);
    }
  }
  get stats() {
    return { streams: this.streams.size, bytes: this.bytes };
  }
}
