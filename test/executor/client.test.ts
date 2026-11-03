import { expect, it, vi } from "vitest";
import { ExecutorClient } from "../../src/executor/client.js";

it("aborts an in-flight request when its caller signal fires", async () => {
  let requestSignal: AbortSignal | null | undefined;
  const fetcher = vi.fn((_: RequestInfo | URL, init?: RequestInit) => {
    requestSignal = init?.signal;
    return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener(
        "abort",
        () => reject(init.signal?.reason),
        { once: true },
      );
    });
  }) as unknown as typeof fetch;
  const client = new ExecutorClient("http://127.0.0.1:9", undefined, fetcher);
  const controller = new AbortController();
  const pending = client.info(controller.signal);
  await Promise.resolve();
  controller.abort(new Error("caller stopped"));
  await expect(pending).rejects.toThrow("caller stopped");
  expect(requestSignal?.aborted).toBe(true);
});

it("places a finite default deadline on client fetches", async () => {
  const fetcher = vi.fn((_: RequestInfo | URL, init?: RequestInit) => {
    return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener(
        "abort",
        () => reject(init.signal?.reason),
        { once: true },
      );
    });
  }) as unknown as typeof fetch;
  const client = new ExecutorClient(
    "http://127.0.0.1:9",
    undefined,
    fetcher,
    10,
  );
  await expect(client.info()).rejects.toThrow("executor.http_timeout");
});
