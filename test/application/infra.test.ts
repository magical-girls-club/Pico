import { afterEach, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretStore } from "../../src/application/secrets.js";
import { DraftBuffer } from "../../src/application/drafts.js";
const paths: string[] = [];
afterEach(() =>
  paths.splice(0).forEach((p) => rmSync(p, { recursive: true, force: true })),
);
it("encrypts private credentials and keeps frozen revisions stable", async () => {
  const root = mkdtempSync(join(tmpdir(), "pico-secrets-"));
  paths.push(root);
  const path = join(root, "secrets.sqlite");
  const store = new SecretStore(path);
  const a = store.put("provider", "private-first");
  store.put("provider", "private-second");
  expect((await store.resolve(a.ref, a.revision)).value).toBe("private-first");
  expect((await store.resolve(a.ref)).value).toBe("private-second");
  store.close();
  expect(readFileSync(path).includes(Buffer.from("private-first"))).toBe(false);
  const reopened = new SecretStore(path);
  expect((await reopened.resolve(a.ref, a.revision)).value).toBe(
    "private-first",
  );
  reopened.remove(a.ref);
  await expect(reopened.resolve(a.ref, a.revision)).rejects.toThrow(/removed/);
  reopened.close();
});
it("resumes draft UTF16 offsets with identity fences and finite retention", () => {
  let now = 1;
  const drafts = new DraftBuffer(() => now, 1000, 1000, 10);
  const event = {
    invocationId: "i",
    attemptId: "a",
    streamId: "s",
    unit: "utf16" as const,
    start: "0",
    end: "3",
    text: "a😀",
    kind: "text" as const,
  };
  drafts.add("t", "e", event);
  const read = drafts.read("t", "e", { from: "1", maxUnits: 100 }) as any;
  expect(read.chunks[0].text).toBe("😀");
  expect(read.nextOffset).toBe("3");
  expect(
    drafts.read("t", "e", { from: "0", maxUnits: 100, attemptId: "wrong" }),
  ).toMatchObject({
    kind: "unavailable",
    reasonCode: "draft_identity_changed",
  });
  now = 20;
  expect(drafts.read("t", "e", { from: "0", maxUnits: 100 })).toMatchObject({
    kind: "unavailable",
  });
  expect(drafts.stats.bytes).toBe(0);
});

it("keeps HTTP byte admission bounded with independent control headroom", async () => {
  const { ByteAdmissionBudget } =
    await import("../../src/application/budget.js");
  const budget = new ByteAdmissionBudget(100, 10);
  const a = budget.acquire(80);
  expect(() => budget.acquire(21)).toThrow();
  const control = budget.acquire(10, "control");
  expect(() => budget.acquire(1, "control")).toThrow();
  a();
  a();
  const b = budget.acquire(100);
  b();
  control();
  expect(() => budget.acquire(Number.NaN)).toThrow();
});
