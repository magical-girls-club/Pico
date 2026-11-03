import type { Persistence } from "../contracts/persistence.js";
import type { FixedToolCall, ToolOutcome } from "../contracts/tool.js";
import { digestJson } from "../codec/digest.js";
import { asContractError, DomainError } from "../codec/errors.js";
interface Receipt {
  digest: string;
  status: "accepted" | "settled" | "unknown";
  outcome?: ToolOutcome;
}
/** Durable local boundary for runtime/MCP effects. Unfinished effects are observed, never blindly replayed. */
export class ToolOperations {
  private readonly repository;
  constructor(private readonly persistence: Persistence) {
    this.repository = persistence.owner("application.tool-operations");
  }
  async execute(
    call: FixedToolCall,
    action: () => Promise<ToolOutcome>,
  ): Promise<ToolOutcome> {
    const digest = digestJson(call).value,
      key = call.executionId,
      previous = this.repository.get<Receipt>(key);
    if (previous) {
      if (previous.value.digest !== digest)
        throw new DomainError(
          "conflict",
          "tool.intent",
          "Execution ID has a different intent.",
        );
      if (previous.value.outcome) return previous.value.outcome;
      return {
        status: "interrupted",
        reason: "tool.effect_unconfirmed",
        effectCertainty: "unknown",
      };
    }
    this.persistence.transaction(() => {
      this.repository.put(key, { digest, status: "accepted" }, null);
      this.persistence.audit.record({
        owner: { moduleId: "application", entityType: "tool", entityId: key },
        eventType: "tool.dispatch.accepted",
        inputDigest: { algorithm: "sha256", value: digest },
        summary: { threadId: call.threadId, toolId: call.tool.toolId },
        usageClass: "new_work",
      });
    });
    let outcome: ToolOutcome;
    let observed = true;
    try {
      outcome = await action();
    } catch (error) {
      observed = false;
      outcome = {
        status: "failed",
        error: asContractError(error),
        effectCertainty: "unknown",
      };
    }
    this.persistence.transaction(() => {
      const row = this.repository.get<Receipt>(key)!;
      this.repository.put(
        key,
        { digest, status: observed ? "settled" : "unknown", outcome },
        row.revision,
      );
      this.persistence.audit.record({
        owner: { moduleId: "application", entityType: "tool", entityId: key },
        eventType: "tool.dispatch.settled",
        resultDigest: digestJson(outcome),
        summary: {
          status: outcome.status,
          effectCertainty: outcome.effectCertainty,
        },
        usageClass: "control",
      });
    });
    return outcome;
  }
  recover(call: FixedToolCall): {
    certainty: "known" | "unknown" | "not_submitted";
    outcome?: ToolOutcome;
  } {
    const receipt = this.repository.get<Receipt>(call.executionId)?.value;
    if (!receipt) return { certainty: "not_submitted" };
    if (
      receipt.digest !== digestJson(call).value ||
      receipt.status !== "settled" ||
      !receipt.outcome
    )
      return { certainty: "unknown" };
    return { certainty: "known", outcome: receipt.outcome };
  }
}
