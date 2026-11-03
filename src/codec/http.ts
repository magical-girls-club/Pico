import { DomainError } from "./errors.js";
import { parseJson } from "./json.js";
/** Bounded wire reads: check each chunk before allocating the complete payload. */
export async function readResponseBytes(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  const declared = response.headers.get("content-length");
  if (
    declared &&
    /^\d+$/.test(declared) &&
    BigInt(declared) > BigInt(maxBytes)
  ) {
    await response.body?.cancel();
    throw new DomainError(
      "quota",
      "http.body_limit",
      "Response exceeds its byte budget.",
    );
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader(),
    chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new DomainError(
          "quota",
          "http.body_limit",
          "Response exceeds its byte budget.",
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
export async function readResponseJson(
  response: Response,
  maxBytes = 1024 * 1024,
): Promise<unknown> {
  const bytes = await readResponseBytes(response, maxBytes);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new DomainError(
      "validation",
      "http.encoding",
      "Response is not valid UTF-8.",
    );
  }
  return parseJson(text, { maxBytes, maxDepth: 64, maxNodes: 100_000 });
}
