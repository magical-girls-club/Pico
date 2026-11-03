import type {
  ExecutionIdentity,
  SubmitRequest,
  Terminal,
  WorkspaceTargetRef,
} from "./contracts.js";
import { sha256 } from "../codec/digest.js";
export class ExecutorClient {
  constructor(
    readonly endpoint: string,
    readonly token?: string,
    readonly fetcher: typeof fetch = fetch,
    readonly defaultTimeoutMs = 10_000,
    readonly workspaceTimeoutMs = 60_000,
  ) {}
  private async call<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    headers.set("content-type", "application/json");
    if (this.token) headers.set("authorization", `Bearer ${this.token}`);
    const bounded = boundedSignal(init.signal, this.defaultTimeoutMs);
    try {
      const r = await this.fetcher(new URL(path, this.endpoint), {
        ...init,
        headers,
        signal: bounded.signal,
      });
      if (!r.ok)
        throw new Error(
          `executor.http_${r.status}:${(await r.text()).slice(0, 512)}`,
        );
      return (await r.json()) as T;
    } finally {
      bounded.dispose();
    }
  }
  info(signal?: AbortSignal) {
    return this.call<any>("/info", signal ? { signal } : {});
  }
  capabilities(signal?: AbortSignal) {
    return this.call<any>("/capabilities", signal ? { signal } : {});
  }
  register(
    operationId: string,
    runtimeAuthority: { installationId: string; recoveryEpoch: string },
    previousFenceReceipt?: string,
    signal?: AbortSignal,
  ) {
    return this.call<any>("/producer/register", {
      method: "POST",
      body: JSON.stringify({
        operationId,
        runtimeAuthority,
        ...(previousFenceReceipt ? { previousFenceReceipt } : {}),
      }),
      ...(signal ? { signal } : {}),
    });
  }
  fence(
    operationId: string,
    binding: { producerSlot: string; producerEpoch: string },
    newRuntimeAuthority: { installationId: string; recoveryEpoch: string },
    reason: string,
    signal?: AbortSignal,
  ) {
    return this.call<any>("/producer/fence", {
      method: "POST",
      body: JSON.stringify({
        operationId,
        ...binding,
        newRuntimeAuthority,
        reason,
      }),
      ...(signal ? { signal } : {}),
    });
  }
  retire(
    operationId: string,
    binding: { producerSlot: string; producerEpoch: string },
    signal?: AbortSignal,
  ) {
    return this.call<any>("/producer/retire", {
      method: "POST",
      body: JSON.stringify({ operationId, ...binding }),
      ...(signal ? { signal } : {}),
    });
  }
  submit(request: SubmitRequest, signal?: AbortSignal) {
    return this.call<any>("/submit", {
      method: "POST",
      body: JSON.stringify(request),
      ...(signal ? { signal } : {}),
    });
  }
  query(identity: ExecutionIdentity, signal?: AbortSignal) {
    return this.call<any>(
      `/query?identity=${encodeURIComponent(JSON.stringify(identity))}`,
      signal ? { signal } : {},
    );
  }
  resume(
    operationId: string,
    identity: ExecutionIdentity,
    inputDigest: string,
    expectedRevision: string,
  ) {
    return this.call<any>("/resume", {
      method: "POST",
      body: JSON.stringify({
        operationId,
        identity,
        inputDigest,
        expectedRevision,
      }),
    });
  }
  cancel(
    operationId: string,
    identity: ExecutionIdentity,
    inputDigest: string,
    reason: string,
  ) {
    return this.call<any>("/cancel", {
      method: "POST",
      body: JSON.stringify({ operationId, identity, inputDigest, reason }),
    });
  }
  output(
    identity: ExecutionIdentity,
    stream: string,
    offset: string,
    limit: string,
  ) {
    return this.call<any>(
      `/read-output?identity=${encodeURIComponent(JSON.stringify(identity))}&stream=${encodeURIComponent(stream)}&offset=${encodeURIComponent(offset)}&limit=${encodeURIComponent(limit)}`,
    );
  }
  acknowledge(
    identity: ExecutionIdentity,
    terminal: Terminal,
    operationId: string,
  ) {
    return this.call<any>("/acknowledge", {
      method: "POST",
      body: JSON.stringify({ identity, terminal, operationId }),
    });
  }
  validateWorkspace(workspace: WorkspaceTargetRef) {
    return this.call<WorkspaceTargetRef>("/workspace/validate", {
      method: "POST",
      body: JSON.stringify(workspace),
    });
  }
  lease(value: Record<string, unknown>) {
    return this.call<any>("/lease", {
      method: "POST",
      body: JSON.stringify(value),
    });
  }
  shutdown(operationId: string) {
    return this.lease({ action: "shutdown", operationId });
  }
  update(operationId: string, targetVersion: string, expectedRevision: string) {
    return this.call<any>("/update", {
      method: "POST",
      body: JSON.stringify({ operationId, targetVersion, expectedRevision }),
    });
  }
  updateStatus(operationId: string) {
    return this.call<any>(
      `/update?operationId=${encodeURIComponent(operationId)}`,
    );
  }
  async readWorkspaceFile(
    workspace: WorkspaceTargetRef,
    path: string,
    signal?: AbortSignal,
  ): Promise<{
    workspaceId: string;
    filename: string;
    mimeType: string;
    byteLength: string;
    digest: { algorithm: "sha256"; value: string };
    bytes: Uint8Array;
  }> {
    const headers = new Headers({ "content-type": "application/json" });
    if (this.token) headers.set("authorization", `Bearer ${this.token}`);
    const bounded = boundedSignal(signal, this.workspaceTimeoutMs);
    try {
      const response = await this.fetcher(
        new URL("/workspace/read-file", this.endpoint),
        {
          method: "POST",
          headers,
          body: JSON.stringify({ workspace, path }),
          signal: bounded.signal,
        },
      );
      if (!response.ok)
        throw new Error(
          `executor.http_${response.status}:${(await response.text()).slice(0, 512)}`,
        );
      if (
        Number(response.headers.get("content-length") ?? 0) >
        48 * 1024 * 1024
      )
        throw new Error("executor.workspace_response_too_large");
      if (!response.body)
        throw new Error("executor.workspace_response_missing");
      const reader = response.body.getReader(),
        chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          total += next.value.length;
          if (total > 48 * 1024 * 1024) {
            await reader.cancel();
            throw new Error("executor.workspace_response_too_large");
          }
          chunks.push(next.value);
        }
      } finally {
        reader.releaseLock();
      }
      const body = JSON.parse(new TextDecoder().decode(concat(chunks))) as {
        workspaceId: string;
        filename: string;
        mimeType: string;
        byteLength: string;
        digest: { algorithm: "sha256"; value: string };
        base64: string;
      };
      if (
        !body ||
        body.workspaceId !== workspace.workspaceId ||
        typeof body.filename !== "string" ||
        body.filename.includes("/") ||
        body.filename.includes("\\") ||
        typeof body.mimeType !== "string" ||
        typeof body.base64 !== "string" ||
        body.digest?.algorithm !== "sha256" ||
        body.base64.length > 45 * 1024 * 1024
      )
        throw new Error("executor.workspace_response_invalid");
      const bytes = new Uint8Array(Buffer.from(body.base64, "base64"));
      if (
        Buffer.from(bytes).toString("base64") !== body.base64 ||
        String(bytes.length) !== body.byteLength ||
        sha256(bytes).value !== body.digest.value
      )
        throw new Error("executor.workspace_integrity");
      return {
        workspaceId: body.workspaceId,
        filename: body.filename,
        mimeType: body.mimeType,
        byteLength: body.byteLength,
        digest: body.digest,
        bytes,
      };
    } finally {
      bounded.dispose();
    }
  }
}

function boundedSignal(
  signal: AbortSignal | null | undefined,
  timeoutMs: number,
) {
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(
    () => controller.abort(new Error("executor.http_timeout")),
    timeoutMs,
  );
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    },
  };
}
function concat(parts: Uint8Array[]) {
  const size = parts.reduce((total, part) => total + part.length, 0),
    result = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}
