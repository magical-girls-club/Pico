import type { ContentRef, JsonValue, OwnerRef } from "../contracts/common.js";
import type { Persistence, OwnerRepository } from "../contracts/persistence.js";
import type { FixedToolCall, ToolOutcome } from "../contracts/tool.js";
import { RUNTIME_DETACH } from "../contracts/tool.js";
import { digestJson, sha256 } from "../codec/digest.js";
import type {
  ExecutorAuthority,
  ExecutionLimits,
  ExecutionReceipt,
  ProducerBinding,
  SubmitRequest,
  WorkspaceTargetRef,
} from "./contracts.js";
import { ExecutorClient } from "./client.js";
import { executionIntentDigest } from "./codec.js";
import { AsyncLocalStorage } from "node:async_hooks";

export interface ExecutorWorkspaceResolver {
  resolve(call: FixedToolCall): Promise<WorkspaceTargetRef>;
}
export type ExecutorClientPurpose = "execute" | "recover" | "ack";
interface StoredBinding {
  binding: ProducerBinding;
  nextSeq: string;
}
interface StoredIntent {
  call: FixedToolCall;
  request: SubmitRequest;
  state: "prepared" | "submitted" | "terminal";
  submissionAttempted?: boolean;
  updatedAt: string;
  outcome?: ToolOutcome;
  remoteReceipt?: ExecutionReceipt;
  outputRefs?: ContentRef[];
  remoteEvidence?: {
    authority: ExecutorAuthority;
    identity: SubmitRequest["identity"];
    inputDigest: SubmitRequest["inputDigest"];
    terminal: ExecutionReceipt["terminal"];
    observedAt: string;
    outputStreams: Array<{
      streamId: string;
      durableEnd: string;
      complete: boolean;
      availableBytes: string;
      gap?: string;
      digest?: string;
      content?: ContentRef;
    }>;
    semanticContent?: ContentRef;
  };
  ackPending?: boolean;
}
export interface ExecutorTransportOptions {
  clientFor(
    call: FixedToolCall,
    purpose?: ExecutorClientPurpose,
  ): ExecutorClient | Promise<ExecutorClient>;
  withClient?<T>(
    call: FixedToolCall,
    purpose: ExecutorClientPurpose,
    action: (client: ExecutorClient) => Promise<T>,
  ): Promise<T>;
  workspace: ExecutorWorkspaceResolver;
  persistence: Persistence;
  runtimeAuthority: { installationId: string; recoveryEpoch: string };
  limits?(call: FixedToolCall): ExecutionLimits;
  pollIntervalMs?: number;
  pollWithinMs?: number;
  queryTimeoutMs?: number;
  cancelObserveMs?: number;
}

/** Bridges frozen runtime calls to the Agent while preserving result evidence before ACK. */
export class ExecutorToolTransport {
  private readonly owner: OwnerRepository;
  private readonly evidenceOwner: OwnerRef = {
    moduleId: "executor",
    entityType: "transport",
    entityId: "remote-executions",
  };
  private readonly ackTimer: ReturnType<typeof setInterval>;
  private readonly clientScope = new AsyncLocalStorage<{
    executionId: string;
    client: ExecutorClient;
  }>();
  constructor(private readonly options: ExecutorTransportOptions) {
    this.owner = options.persistence.owner("executor.transport");
    this.ackTimer = setInterval(() => {
      void this.retryPendingAcks();
    }, 30_000);
    this.ackTimer.unref();
  }
  close() {
    clearInterval(this.ackTimer);
  }

  async execute(
    call: FixedToolCall,
    signal: AbortSignal,
  ): Promise<ToolOutcome> {
    if (signal.aborted && signal.reason === RUNTIME_DETACH)
      return this.unknown("runtime.detached");
    if (signal.aborted)
      return {
        status: "interrupted",
        reason: "cancelled before submission",
        effectCertainty: "none",
      };
    return this.withClient(call, "execute", () =>
      this.executeScoped(call, signal),
    );
  }

  private async executeScoped(
    call: FixedToolCall,
    signal: AbortSignal,
  ): Promise<ToolOutcome> {
    if (signal.aborted && signal.reason === RUNTIME_DETACH)
      return this.unknown("runtime.detached");
    if (signal.aborted)
      return {
        status: "interrupted",
        reason: "cancelled before submission",
        effectCertainty: "none",
      };
    const saved = this.intent(call.executionId);
    if (saved) {
      if (digestJson(saved.call).value !== digestJson(call).value)
        return this.conflict("executor.execution_id_reused");
      if (saved.outcome) return saved.outcome;
      if (!saved.submissionAttempted)
        return this.submitPrepared(call, saved.request, signal);
      return this.observe(call, saved.request, signal, true);
    }
    const client = await this.client(call, "execute"),
      info = await this.withRequestTimeout(
        (requestSignal) => client.info(requestSignal),
        this.options.queryTimeoutMs ?? 5000,
        signal,
      );
    const binding = await this.binding(client, info.authority, signal);
    const workspace = await this.options.workspace.resolve(call);
    if (signal.aborted && signal.reason === RUNTIME_DETACH)
      return this.unknown("runtime.detached");
    if (
      workspace.authority.executorInstallationId !==
        info.authority.executorInstallationId ||
      workspace.authority.recoveryEpoch !== info.authority.recoveryEpoch
    )
      return this.conflict("executor.workspace_authority");
    const limits = this.options.limits?.(call) ?? {
      startWithinMs: 30_000,
      runWithinMs: call.tool.runWithinMs,
      semanticResultMaxBytes: String(call.tool.resultMaxBytes),
      diagnosticOutputMaxBytes: String(
        Math.min(call.tool.resultMaxBytes, 1_048_576),
      ),
    };
    const requestBase = {
      operationId: `executor-submit:${call.executionId}`,
      identity: {
        authority: info.authority,
        producerSlot: binding.binding.producerSlot,
        producerEpoch: binding.binding.producerEpoch,
        submissionSeq: "0",
      },
      executionId: call.executionId,
      tool:
        call.tool.target.kind === "executor"
          ? call.tool.target.name
          : call.tool.name,
      schemaId: call.tool.schema.schemaId,
      workspace,
      actualArguments: call.actualArguments,
      limits,
    };
    let request!: SubmitRequest;
    const intentKey = this.intentKey(call.executionId),
      bindingKey = this.bindingKey(info.authority);
    this.options.persistence.transaction(() => {
      const existing = this.owner.get<StoredIntent>(intentKey);
      if (existing) throw new Error("executor.execution_intent_race");
      const current = this.owner.get<StoredBinding>(bindingKey);
      if (!current) throw new Error("executor.producer_binding_missing");
      const frozen = {
        ...requestBase,
        identity: {
          ...requestBase.identity,
          submissionSeq: current.value.nextSeq,
        },
      };
      request = { ...frozen, inputDigest: executionIntentDigest(frozen) };
      this.owner.put<StoredBinding>(
        bindingKey,
        {
          ...current.value,
          nextSeq: (BigInt(current.value.nextSeq) + 1n).toString(),
        },
        current.revision,
      );
      this.owner.put<StoredIntent>(
        intentKey,
        {
          call: structuredClone(call),
          request,
          state: "prepared",
          updatedAt: new Date().toISOString(),
        },
        null,
      );
    });
    return this.submitPrepared(call, request, signal, client);
  }

  async recover(
    call: FixedToolCall,
    signal: AbortSignal,
  ): Promise<{
    certainty: "known" | "unknown" | "not_submitted";
    outcome?: ToolOutcome;
  }> {
    return this.withClient(call, "recover", () =>
      this.recoverScoped(call, signal),
    );
  }

  private async recoverScoped(
    call: FixedToolCall,
    signal: AbortSignal,
  ): Promise<{
    certainty: "known" | "unknown" | "not_submitted";
    outcome?: ToolOutcome;
  }> {
    const saved = this.intent(call.executionId);
    if (!saved) return { certainty: "not_submitted" };
    if (digestJson(saved.call).value !== digestJson(call).value)
      return { certainty: "unknown" };
    if (saved.outcome) {
      await this.retryAckFor(saved);
      return { certainty: "known", outcome: saved.outcome };
    }
    if (!saved.submissionAttempted) return { certainty: "not_submitted" };
    const result = await this.observe(call, saved.request, signal, true);
    if (result.effectCertainty === "unknown") return { certainty: "unknown" };
    return { certainty: "known", outcome: result };
  }

  private async submitPrepared(
    call: FixedToolCall,
    request: SubmitRequest,
    signal: AbortSignal,
    knownClient?: ExecutorClient,
  ): Promise<ToolOutcome> {
    if (signal.aborted) {
      if (signal.reason === RUNTIME_DETACH)
        return this.unknown("runtime.detached");
      return {
        status: "interrupted",
        reason: "cancelled before submission",
        effectCertainty: "none",
      };
    }
    const client = knownClient ?? (await this.client(call, "execute"));
    if (signal.aborted) {
      if (signal.reason === RUNTIME_DETACH)
        return this.unknown("runtime.detached");
      return {
        status: "interrupted",
        reason: "cancelled before submission",
        effectCertainty: "none",
      };
    }
    this.updateIntent(call.executionId, (item) => ({
      ...item,
      state: "submitted",
      submissionAttempted: true,
      updatedAt: new Date().toISOString(),
    }));
    try {
      await this.withRequestTimeout(
        (requestSignal) => client.submit(request, requestSignal),
        this.options.queryTimeoutMs ?? 5000,
        signal,
      );
    } catch {
      /* Submission may have committed before a disconnect; recover this exact identity. */
    }
    return this.observe(call, request, signal);
  }

  /** Retries ACK after durable local receipt/evidence has committed. Safe to call at startup. */
  async retryPendingAcks(): Promise<number> {
    let count = 0;
    for (const row of this.owner.list<StoredIntent>("intent:")) {
      if (row.value.ackPending && (await this.retryAckFor(row.value))) count++;
    }
    return count;
  }

  private async binding(
    client: ExecutorClient,
    authority: ExecutorAuthority,
    signal?: AbortSignal,
  ): Promise<StoredBinding> {
    const key = this.bindingKey(authority),
      existing = this.owner.get<StoredBinding>(key);
    if (existing) return existing.value;
    const operationId = `executor-producer:${this.options.runtimeAuthority.installationId}:${this.options.runtimeAuthority.recoveryEpoch}:${authority.executorInstallationId}`;
    const registered = (await this.withRequestTimeout(
      (requestSignal) =>
        client.register(
          operationId,
          this.options.runtimeAuthority,
          undefined,
          requestSignal,
        ),
      this.options.queryTimeoutMs ?? 5000,
      signal,
    )) as ProducerBinding;
    const row: StoredBinding = {
      binding: registered,
      nextSeq: registered.nextSubmissionSeq,
    };
    try {
      this.owner.put(key, row, null);
      return row;
    } catch {
      const raced = this.owner.get<StoredBinding>(key);
      if (raced) return raced.value;
      throw new Error("executor.producer_binding_race");
    }
  }
  private bindingKey(authority: ExecutorAuthority) {
    return `binding:${this.options.runtimeAuthority.installationId}:${this.options.runtimeAuthority.recoveryEpoch}:${authority.executorInstallationId}:${authority.recoveryEpoch}`;
  }
  admissionObservation(executionId: string): {
    certainty: "known" | "unknown" | "not_submitted";
    outcome?: ToolOutcome;
  } {
    const saved = this.intent(executionId);
    if (!saved) return { certainty: "not_submitted" };
    return saved.outcome && saved.remoteReceipt?.terminal
      ? { certainty: "known", outcome: saved.outcome }
      : { certainty: "unknown" };
  }
  terminalObservation(executionId: string): {
    certainty: "known" | "unknown";
    outcome?: ToolOutcome;
  } {
    const saved = this.intent(executionId);
    return saved?.outcome && saved.remoteReceipt?.terminal
      ? { certainty: "known", outcome: saved.outcome }
      : { certainty: "unknown" };
  }
  private intentKey(executionId: string) {
    return `intent:${executionId}`;
  }
  private intent(executionId: string) {
    return this.owner.get<StoredIntent>(this.intentKey(executionId))?.value;
  }

  private async observe(
    call: FixedToolCall,
    request: SubmitRequest,
    signal: AbortSignal,
    recovering = false,
  ): Promise<ToolOutcome> {
    if (signal.aborted && signal.reason === RUNTIME_DETACH)
      return this.unknown("runtime.detached");
    let client: ExecutorClient;
    try {
      client = await this.client(call, recovering ? "recover" : "execute");
    } catch {
      return this.unknown(
        signal.reason === RUNTIME_DETACH
          ? "runtime.detached"
          : "executor.client_unavailable",
      );
    }
    const overallMs = signal.aborted
      ? (this.options.cancelObserveMs ?? 5000)
      : (this.options.pollWithinMs ?? 30_000);
    const deadline = Date.now() + overallMs;
    let submitted = false,
      cancellationSent = false;
    while (Date.now() <= deadline) {
      if (signal.aborted && signal.reason === RUNTIME_DETACH)
        return this.unknown("runtime.detached");
      if (signal.aborted && !cancellationSent) {
        cancellationSent = true;
        await this.withRequestTimeout(
          () =>
            client.cancel(
              request.operationId,
              request.identity,
              request.inputDigest.value,
              "runtime_cancelled",
            ),
          this.options.queryTimeoutMs ?? 5000,
        ).catch(() => undefined);
      }
      try {
        const response = (await this.withRequestTimeout(
          (requestSignal) => client.query(request.identity, requestSignal),
          this.options.queryTimeoutMs ?? 5000,
          signal,
        )) as {
          kind?: string;
          receipt?: ExecutionReceipt;
          value?: { receipt?: ExecutionReceipt };
        };
        if (response?.kind === "not_found") {
          if (recovering || submitted)
            return this.unknown("executor.query_not_found_after_submit");
        } else if (response?.kind === "expired")
          return this.unknown("executor.receipt_expired");
        else {
          const receipt =
            response?.kind === "found"
              ? response.value?.receipt
              : (response?.receipt ??
                (response as unknown as ExecutionReceipt));
          if (
            !receipt ||
            receipt.inputDigest?.value !== request.inputDigest.value ||
            digestJson(receipt.identity).value !==
              digestJson(request.identity).value ||
            receipt.executionId !== request.executionId
          )
            return this.unknown("executor.query_untrusted");
          submitted = true;
          if (["completed", "failed", "interrupted"].includes(receipt.status)) {
            if (!this.validTerminal(receipt))
              return this.unknown("executor.terminal_integrity");
            return this.persistTerminal(call, request, receipt);
          }
        }
      } catch {
        if (signal.aborted && signal.reason === RUNTIME_DETACH)
          return this.unknown("runtime.detached");
        if (recovering && !signal.aborted)
          return this.unknown("executor.query_unobserved");
      }
      if (
        signal.aborted &&
        cancellationSent &&
        Date.now() + (this.options.pollIntervalMs ?? 100) >= deadline
      )
        break;
      try {
        await this.delay(this.options.pollIntervalMs ?? 100, signal);
      } catch {
        if (signal.reason === RUNTIME_DETACH)
          return this.unknown("runtime.detached");
      }
    }
    return this.unknown(
      signal.aborted
        ? "executor.cancellation_unobserved"
        : "executor.observation_timeout",
    );
  }

  private async persistTerminal(
    call: FixedToolCall,
    request: SubmitRequest,
    receipt: ExecutionReceipt,
  ): Promise<ToolOutcome> {
    if (
      !receipt.terminal ||
      !receipt.result ||
      receipt.result.kind === "not_ready"
    )
      return this.unknown("executor.terminal_incomplete");
    let mapped: ToolOutcome =
      receipt.result.kind === "available"
        ? receipt.result.outcome
        : {
            status: "interrupted",
            reason: "executor_result_transferred_without_local_evidence",
            effectCertainty: "unknown",
          };
    const image =
      call.tool.target.kind === "executor" &&
      call.tool.target.name === "read_image"
        ? imagePayload(mapped)
        : undefined;
    if (
      call.tool.target.kind === "executor" &&
      call.tool.target.name === "read_image" &&
      mapped.status === "completed" &&
      !image
    )
      return this.unknown("executor.image_result_invalid");
    const evidenceStreams: NonNullable<
      StoredIntent["remoteEvidence"]
    >["outputStreams"] = [];
    const blobs: Array<{
      streamId: string;
      bytes: Uint8Array;
      digest: string;
      gap?: string;
    }> = [];
    const client = await this.client(call, "ack");
    for (const stream of receipt.outputStreams) {
      const parts: Uint8Array[] = [];
      let offset = 0n,
        gap: string | undefined;
      while (offset < BigInt(stream.durableEnd)) {
        try {
          const page = (await this.withRequestTimeout(
            () =>
              client.output(
                request.identity,
                stream.streamId,
                offset.toString(),
                "65536",
              ),
            this.options.queryTimeoutMs ?? 5000,
          )) as any;
          if (page.streamId !== stream.streamId) {
            gap = "executor.output_stream_mismatch";
            break;
          }
          if (page.gap) gap = page.gap.reasonCode;
          if (!Array.isArray(page.chunks) || page.chunks.length === 0) {
            if (offset < BigInt(stream.durableEnd))
              gap ??= "executor.output_gap";
            break;
          }
          for (const chunk of page.chunks) {
            const bytes = new Uint8Array(
              Buffer.from(String(chunk.data), "base64"),
            );
            if (
              sha256(bytes).value !== chunk.digest?.value ||
              BigInt(chunk.offset) !== offset
            ) {
              gap = "executor.output_integrity";
              break;
            }
            parts.push(bytes);
            offset += BigInt(bytes.length);
          }
          if (gap) break;
        } catch {
          gap = "executor.output_unobserved";
          break;
        }
      }
      const bytes = concat(parts),
        digest = sha256(bytes).value;
      blobs.push({
        streamId: stream.streamId,
        bytes,
        digest,
        ...(gap ? { gap } : {}),
      });
      evidenceStreams.push({
        streamId: stream.streamId,
        durableEnd: stream.durableEnd,
        complete: stream.complete,
        availableBytes: String(bytes.length),
        ...(gap ? { gap } : {}),
        ...(bytes.length ? { digest } : {}),
      });
    }
    if (
      evidenceStreams.some(
        (stream) => BigInt(stream.availableBytes) < BigInt(stream.durableEnd),
      )
    )
      return this.unknown("executor.output_evidence_incomplete");
    const intentKey = this.intentKey(call.executionId),
      existing = this.owner.get<StoredIntent>(intentKey);
    if (!existing) return this.unknown("executor.local_intent_missing");
    let outputRefs: ContentRef[] = [];
    let remoteEvidence!: NonNullable<StoredIntent["remoteEvidence"]>;
    // Content refs and the terminal record commit together before the remote ACK can discard its result.
    this.options.persistence.transaction(() => {
      const current = this.owner.get<StoredIntent>(intentKey);
      if (!current || current.value.outcome) return;
      outputRefs = [];
      const persistedStreams = evidenceStreams.map((stream, index) => {
        const blob = blobs[index]!;
        if (!blob.bytes.length) return stream;
        const ref = this.options.persistence.content.put(
          this.evidenceOwner,
          blob.bytes,
          "application/octet-stream",
          `executor-output:${call.executionId}:${stream.streamId}`,
          "strong",
        );
        outputRefs.push(ref);
        return { ...stream, content: ref };
      });
      remoteEvidence = {
        authority: request.identity.authority,
        identity: request.identity,
        inputDigest: request.inputDigest,
        terminal: receipt.terminal,
        observedAt: new Date().toISOString(),
        outputStreams: persistedStreams,
      };
      let semanticContent: ContentRef | undefined;
      if (image && mapped.status === "completed") {
        semanticContent = this.options.persistence.content.put(
          this.evidenceOwner,
          image.bytes,
          image.mimeType,
          `executor-image:${call.executionId}`,
          "strong",
        );
        this.options.persistence.content.attach(
          {
            moduleId: "runtime",
            entityType: "thread",
            entityId: call.threadId,
          },
          semanticContent,
          `executor-image:${call.executionId}`,
          "strong",
        );
        outputRefs.push(semanticContent);
        const value = {
          kind: "pico.multimodal-tool-result" as const,
          version: 1,
          text: image.text,
          images: [
            {
              type: "image" as const,
              mimeType: image.mimeType,
              name: image.name,
              content: semanticContent,
            },
          ],
        } as unknown as JsonValue;
        mapped = { ...mapped, result: { ...mapped.result, value } };
      }
      remoteEvidence = {
        ...remoteEvidence,
        ...(semanticContent ? { semanticContent } : {}),
      };
      const saved: StoredIntent = {
        ...current.value,
        state: "terminal",
        updatedAt: new Date().toISOString(),
        outcome: mapped,
        remoteReceipt: receipt,
        outputRefs,
        remoteEvidence,
        ackPending: true,
      };
      this.owner.put(intentKey, saved, current.revision);
    });
    const saved = this.intent(call.executionId);
    if (!saved?.outcome)
      return this.unknown("executor.local_terminal_commit_failed");
    await this.retryAckFor(saved);
    return saved.outcome;
  }

  private async retryAckFor(item: StoredIntent): Promise<boolean> {
    if (!item.ackPending || !item.remoteReceipt?.terminal)
      return !item.ackPending;
    try {
      const call = item.call;
      await this.withClient(call, "ack", async (client) => {
        await this.withRequestTimeout(
          () =>
            client.acknowledge(
              item.request.identity,
              item.remoteReceipt!.terminal!,
              `executor-ack:${call.executionId}`,
            ),
          this.options.queryTimeoutMs ?? 5000,
        );
      });
      this.updateIntent(call.executionId, (current) => ({
        ...current,
        ackPending: false,
        updatedAt: new Date().toISOString(),
      }));
      return true;
    } catch {
      return false;
    }
  }

  private validTerminal(receipt: ExecutionReceipt): boolean {
    if (
      !receipt.terminal ||
      receipt.result.kind === "not_ready" ||
      receipt.result.kind === "transferred"
    )
      return false;
    if (
      BigInt(receipt.terminal.terminalRevision) !==
      BigInt(receipt.receiptRevision)
    )
      return false;
    const digest = digestJson({
      identity: receipt.identity,
      executionId: receipt.executionId,
      status: receipt.status,
      effectCertainty: receipt.effectCertainty,
      result: receipt.result,
      ...(receipt.error ? { error: receipt.error } : {}),
    });
    return (
      receipt.terminal.terminalDigest.algorithm === "sha256" &&
      digest.value === receipt.terminal.terminalDigest.value &&
      receipt.result.outcome.status === receipt.status
    );
  }

  private updateIntent(
    id: string,
    update: (current: StoredIntent) => StoredIntent,
  ) {
    const key = this.intentKey(id),
      row = this.owner.get<StoredIntent>(key);
    if (row) this.owner.put(key, update(row.value), row.revision);
  }
  private client(call: FixedToolCall, purpose: ExecutorClientPurpose) {
    const current = this.clientScope.getStore();
    if (current?.executionId === call.executionId)
      return Promise.resolve(current.client);
    return Promise.resolve(this.options.clientFor(call, purpose));
  }
  private async withClient<T>(
    call: FixedToolCall,
    purpose: ExecutorClientPurpose,
    action: (client: ExecutorClient) => Promise<T>,
  ): Promise<T> {
    const current = this.clientScope.getStore();
    if (current?.executionId === call.executionId)
      return action(current.client);
    const run = async (client: ExecutorClient) =>
      this.clientScope.run({ executionId: call.executionId, client }, () =>
        action(client),
      );
    if (this.options.withClient)
      return this.options.withClient(call, purpose, run);
    return run(await this.options.clientFor(call, purpose));
  }
  private async withRequestTimeout<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    ms: number,
    parentSignal?: AbortSignal,
  ): Promise<T> {
    if (parentSignal?.aborted)
      throw parentSignal.reason ?? new Error("executor.request_aborted");
    const controller = new AbortController();
    const abort = () => controller.abort(parentSignal?.reason);
    parentSignal?.addEventListener("abort", abort, { once: true });
    let timer: ReturnType<typeof setTimeout>;
    try {
      return await Promise.race([
        operation(controller.signal),
        new Promise<T>((_, reject) => {
          timer = setTimeout(() => {
            const error = new Error("executor.transport_timeout");
            controller.abort(error);
            reject(error);
          }, ms);
        }),
      ]);
    } finally {
      clearTimeout(timer!);
      parentSignal?.removeEventListener("abort", abort);
      if (!controller.signal.aborted)
        controller.abort(new Error("executor.request_complete"));
    }
  }
  private delay(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", abort);
        resolve();
      }, ms);
      const abort = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        reject(signal.reason ?? new Error("executor.observation_detached"));
      };
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
  }
  private unknown(code: string): ToolOutcome {
    return { status: "interrupted", reason: code, effectCertainty: "unknown" };
  }
  private conflict(code: string): ToolOutcome {
    return {
      status: "failed",
      error: { category: "conflict", code, message: code },
      effectCertainty: "none",
    };
  }
}

function concat(parts: Uint8Array[]) {
  const length = parts.reduce((total, part) => total + part.length, 0),
    result = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function imagePayload(
  outcome: ToolOutcome,
):
  | { mimeType: string; bytes: Uint8Array; name: string; text: string }
  | undefined {
  if (
    outcome.status !== "completed" ||
    !outcome.result.value ||
    typeof outcome.result.value !== "object" ||
    Array.isArray(outcome.result.value)
  )
    return;
  const raw = outcome.result.value as Record<string, unknown>;
  if (
    raw.kind !== "pico.multimodal-tool-result" ||
    raw.version !== 1 ||
    !Array.isArray(raw.images) ||
    raw.images.length !== 1
  )
    return;
  const image = raw.images[0] as Record<string, unknown>,
    mimeType = image.mimeType,
    data = image.data;
  if (
    image.type !== "image" ||
    !["image/png", "image/jpeg", "image/webp"].includes(String(mimeType)) ||
    typeof data !== "string" ||
    data.length > 6 * 1024 * 1024 ||
    typeof raw.text !== "string"
  )
    return;
  const bytes = new Uint8Array(Buffer.from(data, "base64"));
  if (!bytes.length || Buffer.from(bytes).toString("base64") !== data) return;
  const name = typeof image.name === "string" ? image.name : "image";
  return { mimeType: String(mimeType), bytes, name, text: raw.text };
}

export function executorAdapter(transport: ExecutorToolTransport) {
  return {
    executor: (call: FixedToolCall, signal: AbortSignal) =>
      transport.execute(call, signal),
    recover: (call: FixedToolCall, signal: AbortSignal) =>
      transport.recover(call, signal),
  };
}
