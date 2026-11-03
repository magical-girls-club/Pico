import { RUNTIME_DETACH } from "../contracts/tool.js";
import type { ToolDispatchPort } from "../runtime/contracts.js";
import type { FixedToolCall } from "../contracts/tool.js";
import type { ExecutorToolTransport } from "../executor/transport.js";
import type { ToolOperations } from "./tool-operations.js";
/** A transport failure cannot masquerade as a settled semantic outcome. */
export class ObservingDispatcher implements ToolDispatchPort {
  constructor(
    private readonly dispatcher: ToolDispatchPort,
    private readonly executor: ExecutorToolTransport,
    private readonly local: ToolOperations,
  ) {}
  freezeTools(...args: Parameters<ToolDispatchPort["freezeTools"]>) {
    return this.dispatcher.freezeTools(...args);
  }
  async dispatch(
    calls: FixedToolCall[],
    options: Parameters<ToolDispatchPort["dispatch"]>[1],
  ) {
    const outcomes = await this.dispatcher.dispatch(calls, options);
    return outcomes.map((result) => {
      const call = calls.find((c) => c.executionId === result.executionId)!;
      const observation =
        call.tool.target.kind === "executor"
          ? this.executor.admissionObservation(call.executionId)
          : this.local.recover(call);
      if (
        options.signal.aborted &&
        options.signal.reason === RUNTIME_DETACH &&
        observation.certainty !== "known"
      )
        return { ...result, certainty: "unknown" as const };
      if (
        observation.certainty === "not_submitted" &&
        result.outcome.effectCertainty === "none"
      )
        return { ...result, certainty: "known" as const };
      return {
        ...result,
        certainty:
          observation.certainty === "known"
            ? ("known" as const)
            : ("unknown" as const),
      };
    });
  }
  async recover(
    calls: FixedToolCall[],
    options: Parameters<NonNullable<ToolDispatchPort["recover"]>>[1],
  ) {
    return Promise.all(
      calls.map(async (call) => ({
        executionId: call.executionId,
        ...(call.tool.target.kind === "executor"
          ? await this.executor.recover(call, options.signal)
          : this.local.recover(call)),
      })),
    );
  }
}
