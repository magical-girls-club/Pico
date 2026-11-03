import { afterEach, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { CommandContext, Revision } from "../../src/contracts/common.js";
import type {
  ModelInvocation,
  ProviderInstance,
} from "../../src/contracts/model.js";
import {
  SecretStore,
  type SecretStoreOptions,
} from "../../src/application/secrets.js";
import { createModelService } from "../../src/model/service.js";
import { openPersistence } from "../../src/persistence/index.js";

const roots: string[] = [];
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function setup(options: SecretStoreOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), "pico-secret-store-"));
  roots.push(root);
  const persistence = openPersistence({ path: join(root, "runtime.sqlite") });
  const path = join(root, "secrets.sqlite");
  const secrets = new SecretStore(path, persistence, options);
  cleanups.push(() => {
    secrets.close();
    persistence.close();
  });
  const context = (operationId: string): CommandContext => ({
    operationId,
    actor: { kind: "user", principalId: "secret-test" },
    receiverAuthority: persistence.authority,
    requiredContract: { name: "pico.secret-test", major: 1 },
  });
  return { root, path, persistence, secrets, context };
}

it("shares the Runtime SQLite transaction, deduplicates values, and preserves the active head after failed CAS", async () => {
  const { persistence, secrets } = setup();
  const first = secrets.put("provider/a", "active credential");
  expect(secrets.put("provider/a", "active credential")).toEqual(first);
  const storedRows = JSON.stringify(
    persistence.owner("secrets").list("revision/"),
  );
  expect(storedRows).not.toContain("active credential");
  expect(storedRows).toContain(first.ref);
  expect(() =>
    persistence.transaction(() => {
      secrets.replace(first.ref, first.revision, "staged replacement");
      throw new Error("reject outer state update");
    }),
  ).toThrow("reject outer state update");
  await expect(secrets.resolve(first.ref)).resolves.toMatchObject({
    value: "active credential",
    revision: first.revision,
  });
  expect(() => secrets.replace(first.ref, "0", "stale replacement")).toThrow(
    expect.objectContaining({ code: "secret.revision_changed" }),
  );
  await expect(secrets.resolve(first.ref)).resolves.toMatchObject({
    value: "active credential",
    revision: first.revision,
  });
});

it("pins frozen revisions across SecretStore restart and releases them after a terminal model call", async () => {
  const {
    root,
    path,
    persistence,
    context,
    secrets: initialStore,
  } = setup({
    unprotectedRevisionWindow: 2,
    revisionTtlMs: 0,
  });
  let secrets = initialStore;
  const first = secrets.put("provider/p", "frozen credential");
  const resolver = {
    resolve: (ref: string, revision?: string) => secrets.resolve(ref, revision),
    retain: (ref: string, revision: string, ownerId: string) =>
      secrets.retain(ref, revision, ownerId),
    release: (ownerId: string) => secrets.release(ownerId),
  };
  const service = createModelService({
    persistence,
    secrets: resolver,
    retryDelayMs: 0,
    fetch: async (_input, init) => {
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe("Bearer frozen credential");
      return new Response(
        'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  service.registerModelAdapter({
    id: "openai-chat-completions",
    protocols: ["chat-completions"],
  });
  const instance: ProviderInstance = {
    id: "p",
    typeId: "openai-compatible",
    label: "test provider",
    revision: "0" as Revision,
    baseUrl: "https://provider.invalid/v1",
    protocol: "chat-completions",
    models: ["m"],
    credentialRef: first.ref,
    credentialRevision: first.revision,
  };
  const model = {
    id: "m",
    name: "m",
    label: "model",
    protocol: "chat-completions" as const,
    supportsImages: true,
    parameterSchema: { type: "object" },
  };
  service.putProvider(context("provider-create"), instance, [model]);
  const selection = {
    instanceId: "p",
    modelId: "m",
    adapterId: "openai-chat-completions",
    parameters: {},
  };
  const targetRef = service.freeze("frozen-invocation", selection);
  const rotated = secrets.put("provider/p", "current credential");
  const storedProvider = persistence
    .owner("model")
    .get<ProviderInstance>("provider/p")!.value;
  service.putProvider(
    context("provider-rotate"),
    { ...storedProvider, credentialRevision: rotated.revision },
    [model],
    storedProvider.revision,
  );

  secrets.close();
  secrets = new SecretStore(path, persistence, {
    unprotectedRevisionWindow: 2,
    revisionTtlMs: 0,
  });
  cleanups.push(() => secrets.close());
  await expect(secrets.resolve(first.ref, first.revision)).resolves.toEqual({
    value: "frozen credential",
    revision: first.revision,
  });

  const request: ModelInvocation = {
    invocationId: "frozen-invocation",
    operationId: "invoke-frozen",
    purpose: "primary",
    selection,
    targetRef,
    prompt: { systemText: "", turns: [], tools: [], parameters: {} },
    inputDigest: { algorithm: "sha256", value: "a".repeat(64) },
    sources: [],
    applicationOwner: {
      moduleId: "runtime",
      entityType: "thread",
      entityId: "thread-1",
    },
  };
  await service.complete(request, { signal: new AbortController().signal });
  expect(
    persistence
      .owner("model")
      .get<{ status: string }>("invocation/frozen-invocation")?.value.status,
  ).toBe("settled");
  await expect(
    secrets.resolve(first.ref, first.revision),
  ).rejects.toMatchObject({
    code: "secret.revision",
  });
  await expect(
    secrets.resolve(rotated.ref, rotated.revision),
  ).resolves.toMatchObject({
    value: "current credential",
  });
  expect(
    JSON.stringify(persistence.owner("secrets").list("revision/")),
  ).not.toContain("current credential");
  const discardedTarget = service.freeze("discarded-target", selection);
  expect(discardedTarget).toBe("target/discarded-target");
  const third = secrets.put("provider/p", "third credential");
  expect(third.revision).toBe("3");
  service.releaseFrozenTarget("discarded-target");
  await expect(
    secrets.resolve(rotated.ref, rotated.revision),
  ).rejects.toMatchObject({
    code: "secret.revision",
  });
  expect(readFileSync(join(root, "secret-master.key")).length).toBe(32);
});

it("allows release at protected-revision capacity and retains every still-pinned version", async () => {
  const { secrets } = setup({ unprotectedRevisionWindow: 2 });
  const one = secrets.put("provider/capacity", "one");
  secrets.retain(one.ref, one.revision, "frozen/one");
  const two = secrets.put("provider/capacity", "two");
  secrets.retain(two.ref, two.revision, "frozen/two");
  expect(() => secrets.put("provider/capacity", "three")).toThrow(
    expect.objectContaining({ code: "secret.protected_revisions" }),
  );
  await expect(secrets.resolve(one.ref, one.revision)).resolves.toMatchObject({
    value: "one",
  });
  secrets.release("frozen/one");
  const three = secrets.put("provider/capacity", "three");
  expect(three.revision).toBe("3");
  await expect(secrets.resolve(two.ref, two.revision)).resolves.toMatchObject({
    value: "two",
  });
  secrets.release("frozen/two");
  secrets.release("frozen/one");
});

it("sweeps only unreferenced, unpinned secret references after the grace period", async () => {
  const { secrets } = setup({ orphanGraceMs: 0 });
  const active = secrets.put("stage/active", "current");
  const staged = secrets.put("stage/orphan", "unreferenced");
  secrets.retain(staged.ref, staged.revision, "in-flight-stage");
  expect(secrets.sweepOrphans([active.ref], 0)).toBe(0);
  secrets.release("in-flight-stage");
  expect(secrets.sweepOrphans([active.ref], 0)).toBe(1);
  await expect(secrets.resolve(active.ref)).resolves.toMatchObject({
    value: "current",
  });
  await expect(secrets.resolve(staged.ref)).rejects.toMatchObject({
    code: "secret.unavailable",
  });
});
