import { createHash } from "node:crypto";
import type { Digest } from "../contracts/common.js";
import { canonicalJson } from "./json.js";

export function sha256(value: string | Uint8Array): Digest {
  return {
    algorithm: "sha256",
    value: createHash("sha256").update(value).digest("hex"),
  };
}
export function digestJson(value: unknown): Digest {
  return sha256(canonicalJson(value));
}
export function equalDigest(left: Digest, right: Digest): boolean {
  return left.algorithm === right.algorithm && left.value === right.value;
}
