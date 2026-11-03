import { afterEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { CommandContext } from "../../src/contracts/common.js";
import { ApplicationConnections } from "../../src/application/connections.js";
import { ApplicationStateOwner } from "../../src/application/state.js";
import { SecretStore } from "../../src/application/secrets.js";
import { openPersistence } from "../../src/persistence/index.js";

const roots: string[] = [];
const close: Array<() => void> = [];
afterEach(() => {
  for (const fn of close.splice(0)) fn();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function setup(onChanged: (next: any, previous?: any) => void = () => {}) {
  const root = mkdtempSync(join(tmpdir(), "pico-connections-"));
  roots.push(root);
  const persistence = openPersistence({ path: join(root, "runtime.sqlite") });
  const secrets = new SecretStore(join(root, "secrets.sqlite"), persistence);
  const state = new ApplicationStateOwner(persistence);
  close.push(() => {
    secrets.close();
    persistence.close();
  });
  const context = (operationId: string): CommandContext => ({
    operationId,
    actor: { kind: "user", principalId: "test" },
    receiverAuthority: persistence.authority,
    requiredContract: { name: "pico.application", major: 1 },
  });
  return {
    persistence,
    secrets,
    state,
    context,
    connections: new ApplicationConnections(
      persistence,
      state,
      secrets,
      onChanged,
    ),
  };
}

it("keeps connection credentials atomic across CAS rejection, replay, conflicts, and rotation", async () => {
  const { secrets, state, context, connections } = setup();
  const createCtx = context("create-connection");
  const created = connections.upsert(createCtx, undefined, {
    name: "Build",
    endpointUrl: "https://executor.invalid",
    workspaceRoot: "/work",
    accessToken: "token-one",
  });
  expect(created.kind).toBe("committed");
  if (created.kind !== "committed") return;
  const id = created.value.id;
  const firstRecord = state.executorConnections.get(id)!;
  const firstSecret = await secrets.resolve(
    firstRecord.secretRef!,
    firstRecord.credentialRevision,
  );
  expect(firstSecret?.value).toBe("token-one");
  expect(JSON.stringify(created.value)).not.toContain("secret:");

  const stale = connections.upsert(context("stale-rotation"), id, {
    accessToken: "must-not-stick",
    expectedRevision: "0" as never,
  });
  expect(stale.kind).toBe("rejected");
  expect(
    (
      await secrets.resolve(
        firstRecord.secretRef!,
        firstRecord.credentialRevision,
      )
    )?.value,
  ).toBe("token-one");

  const rotateCtx = context("rotate-connection");
  const rotated = connections.upsert(rotateCtx, id, {
    accessToken: "token-two",
    expectedRevision: firstRecord.revision,
  });
  expect(rotated.kind).toBe("committed");
  if (rotated.kind !== "committed") return;
  const rotatedRecord = state.executorConnections.get(id)!;
  expect(
    (
      await secrets.resolve(
        rotatedRecord.secretRef!,
        rotatedRecord.credentialRevision,
      )
    )?.value,
  ).toBe("token-two");
  const replay = connections.upsert(rotateCtx, id, {
    accessToken: "token-two",
    expectedRevision: firstRecord.revision,
  });
  expect(replay).toMatchObject({
    kind: "committed",
    duplicate: true,
    value: { revision: rotated.value.revision },
  });
  expect(
    connections.upsert(rotateCtx, id, {
      accessToken: "token-three",
      expectedRevision: firstRecord.revision,
    }),
  ).toMatchObject({ kind: "rejected", error: { code: "operation.intent" } });
  expect(
    (
      await secrets.resolve(
        rotatedRecord.secretRef!,
        rotatedRecord.credentialRevision,
      )
    )?.value,
  ).toBe("token-two");
});

it("requires explicit credential replacement or clear when changing a credentialed endpoint", async () => {
  const changes: Array<{ next: any; previous?: any }> = [];
  const { secrets, state, context, connections } = setup((next, previous) =>
    changes.push({ next, previous }),
  );
  const created = connections.upsert(context("profile-create"), undefined, {
    name: "Build",
    endpointUrl: "https://old-executor.invalid",
    workspaceRoot: "/old-work",
    accessToken: "old-secret",
  });
  expect(created.kind).toBe("committed");
  if (created.kind !== "committed") return;
  const before = state.executorConnections.get(created.value.id)!;

  const implicit = connections.upsert(
    context("implicit-endpoint-change"),
    before.id,
    {
      endpointUrl: "https://new-executor.invalid",
      workspaceRoot: "/new-work",
      expectedRevision: before.revision,
    },
  );
  expect(implicit).toMatchObject({
    kind: "rejected",
    error: { code: "connection.credential_target_change" },
  });
  expect(state.executorConnections.get(before.id)).toEqual(before);
  expect(
    (await secrets.resolve(before.secretRef!, before.credentialRevision))
      ?.value,
  ).toBe("old-secret");
  expect(changes).toHaveLength(1);

  const explicitNewKey = connections.upsert(
    context("explicit-new-key"),
    before.id,
    {
      endpointUrl: "https://new-executor.invalid",
      workspaceRoot: "/new-work",
      accessToken: "new-secret",
      expectedRevision: before.revision,
    },
  );
  expect(explicitNewKey.kind).toBe("committed");
  const afterKey = state.executorConnections.get(before.id)!;
  expect(afterKey).toMatchObject({
    endpointUrl: "https://new-executor.invalid/",
    workspaceRoot: "/new-work",
    credentialConfigured: true,
  });
  expect(
    (await secrets.resolve(afterKey.secretRef!, afterKey.credentialRevision))
      ?.value,
  ).toBe("new-secret");
  expect(changes[1]?.previous?.endpointUrl).toBe(
    "https://old-executor.invalid/",
  );
  expect(changes[1]?.next?.endpointUrl).toBe("https://new-executor.invalid/");

  const clear = connections.upsert(context("explicit-clear"), before.id, {
    endpointUrl: "https://third-executor.invalid",
    accessToken: "",
    expectedRevision: afterKey.revision,
  });
  expect(clear.kind).toBe("committed");
  const afterClear = state.executorConnections.get(before.id)!;
  expect(afterClear).toMatchObject({
    endpointUrl: "https://third-executor.invalid/",
    credentialConfigured: false,
  });
  expect(afterClear.secretRef).toBeUndefined();
  expect(afterClear.credentialRevision).toBeUndefined();
  expect(changes[2]?.previous?.endpointUrl).toBe(
    "https://new-executor.invalid/",
  );
});

it("reports token-only rotation with an unchanged endpoint and profile fields to the callback", () => {
  const changes: Array<{ next: any; previous?: any }> = [];
  const { state, context, connections } = setup((next, previous) =>
    changes.push({ next, previous }),
  );
  const created = connections.upsert(context("token-create"), undefined, {
    name: "Build",
    endpointUrl: "https://executor.invalid",
    workspaceRoot: "/work",
    accessToken: "one",
  });
  expect(created.kind).toBe("committed");
  if (created.kind !== "committed") return;
  const before = state.executorConnections.get(created.value.id)!;
  const rotated = connections.upsert(context("token-rotate"), before.id, {
    accessToken: "two",
    expectedRevision: before.revision,
  });
  expect(rotated.kind).toBe("committed");
  expect(changes[1]?.next?.endpointUrl).toBe(changes[1]?.previous?.endpointUrl);
  expect(changes[1]?.next?.workspaceRoot).toBe(
    changes[1]?.previous?.workspaceRoot,
  );
  expect(changes[1]?.next?.secretRef).not.toBe(changes[1]?.previous?.secretRef);
});
