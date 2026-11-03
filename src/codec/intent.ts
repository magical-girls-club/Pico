import type { CommandContext, StateAuthorityRef } from "../contracts/common.js";
import { DomainError } from "./errors.js";
import { digestJson } from "./digest.js";

/** Digest a normalized command intent together with the trusted command envelope.
 * Transport IDs, attempts and observation deadlines stay outside this value.
 */
export function commandIntentDigest(
  context: CommandContext,
  intent: unknown,
  expectedAuthority: StateAuthorityRef,
) {
  const actor = context?.actor;
  if (
    !context ||
    typeof context.operationId !== "string" ||
    !context.operationId.trim() ||
    context.operationId.length > 512 ||
    !actor ||
    typeof actor.principalId !== "string" ||
    !actor.principalId.trim() ||
    !["user", "agent", "integration", "runtime"].includes(actor.kind) ||
    !context.requiredContract ||
    typeof context.requiredContract.name !== "string" ||
    !context.requiredContract.name.trim() ||
    context.requiredContract.major !== 1
  ) {
    throw new DomainError(
      "validation",
      "command.context_invalid",
      "The command context is invalid.",
    );
  }
  if (
    !context.receiverAuthority ||
    context.receiverAuthority.installationId !==
      expectedAuthority.installationId ||
    context.receiverAuthority.recoveryEpoch !== expectedAuthority.recoveryEpoch
  ) {
    throw new DomainError(
      "conflict",
      "authority.changed",
      "The command context is invalid or belongs to another state authority.",
    );
  }
  if (actor.originOwner !== undefined) {
    const origin = actor.originOwner;
    if (
      !origin ||
      typeof origin.moduleId !== "string" ||
      !origin.moduleId.trim() ||
      typeof origin.entityType !== "string" ||
      !origin.entityType.trim() ||
      typeof origin.entityId !== "string" ||
      !origin.entityId.trim()
    ) {
      throw new DomainError(
        "validation",
        "command.actor_invalid",
        "The command actor is invalid.",
      );
    }
  }
  return digestJson({
    contract: context.requiredContract,
    actor,
    targetAuthority: context.receiverAuthority,
    intent,
  });
}
