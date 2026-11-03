import type { SubmitRequest } from "./contracts.js";
import { digestJson } from "../codec/digest.js";
/** Digest of every immutable submit field other than the independent execution identity and this digest. */
export function executionIntentDigest(
  request: Omit<SubmitRequest, "inputDigest">,
): SubmitRequest["inputDigest"] {
  return digestJson({
    executionId: request.executionId,
    tool: request.tool,
    schemaId: request.schemaId,
    workspace: request.workspace,
    actualArguments: request.actualArguments,
    limits: request.limits,
  });
}
