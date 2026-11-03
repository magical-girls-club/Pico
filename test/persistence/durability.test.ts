import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SQLitePersistence } from "../../src/persistence/index.js";
const roots: string[] = [];
const stores: SQLitePersistence[] = [];
const owner = { moduleId: "test", entityType: "test", entityId: "a" };
function open(extra = {}) {
  const root = mkdtempSync(join(tmpdir(), "pico-durable-"));
  roots.push(root);
  const options = { path: join(root, "state.sqlite"), ...extra };
  const db = new SQLitePersistence(options);
  stores.push(db);
  return { db, options };
}
afterEach(() => {
  for (const db of stores.splice(0)) db.close();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
describe("durable state and journal", () => {
  it("rolls state, audit and cursor back together including nested savepoints", () => {
    const { db } = open();
    const repo = db.owner("test");
    const initial = db.notificationCursor();
    expect(() =>
      db.transaction(() => {
        repo.put("a", { x: 1 });
        db.audit.record({
          owner,
          eventType: "test",
          notification: { type: "test" },
        });
        throw Error("fail");
      }),
    ).toThrow();
    expect(repo.get("a")).toBeUndefined();
    expect(db.notificationCursor()).toEqual(initial);
    expect(db.auditPage()).toEqual([]);
    db.transaction(() => {
      repo.put("a", { x: 2 });
      expect(() =>
        db.transaction(() => {
          repo.put("a", { x: 3 });
          throw Error("nested");
        }),
      ).toThrow();
    });
    expect(repo.get("a")?.value).toEqual({ x: 2 });
  });
  it("preserves authority and receipts on normal restart and enforces single ownership", () => {
    const { db, options } = open();
    const authority = db.authority;
    db.owner("test").put("receipt", { result: "done" }, null);
    expect(() => new SQLitePersistence(options)).toThrow(/owns/);
    db.close();
    const reopened = new SQLitePersistence(options);
    stores.push(reopened);
    expect(reopened.authority).toEqual(authority);
    expect(reopened.owner("test").get("receipt")?.value).toEqual({
      result: "done",
    });
  });
  it("retains a bounded replay window and requests resync before its floor", () => {
    const { db } = open({ notificationMaxEvents: 2 });
    const before = db.notificationCursor();
    for (let i = 0; i < 5; i++)
      db.audit.record({ owner, eventType: "test", notification: { index: i } });
    expect(db.notifications(before)).toEqual({
      kind: "resync_required",
      reasonCode: "window_expired",
    });
    const after = { ...db.notificationCursor(), sequence: "3" };
    const result = db.notifications(after);
    expect(result.kind).toBe("events");
    if (result.kind === "events")
      expect(result.events.map((e) => e.cursor.sequence)).toEqual(["4", "5"]);
  });
  it("rejects admission atomically while retaining control reserve", () => {
    const { db } = open({ outboxMaxEvents: 1 });
    const repo = db.owner("test");
    expect(() =>
      db.transaction(() => {
        repo.put("a", { n: 1 });
        db.audit.record({ owner, eventType: "one" });
        db.audit.record({ owner, eventType: "two" });
      }),
    ).toThrow(/capacity/);
    expect(repo.get("a")).toBeUndefined();
    db.transaction(() => {
      db.audit.record({ owner, eventType: "one" });
      db.audit.record({ owner, eventType: "cancel", usageClass: "control" });
    });
    expect(db.auditPage()).toHaveLength(2);
  });
  it("protects owner content and only reclaims unprotected content after grace", () => {
    let clock = Date.now();
    const { db } = open({
      clock: () => clock,
      orphanContentGraceMs: 1,
      softContentTtlMs: 1,
    });
    const content = db.content.put(
      owner,
      Buffer.from("durable"),
      "text/plain",
      "context",
    );
    expect(() =>
      db.content.read(content, { ...owner, entityId: "other" }),
    ).toThrow(/reference/);
    clock += 100;
    db.maintenance();
    expect(Buffer.from(db.content.read(content, owner)).toString()).toBe(
      "durable",
    );
    db.content.release(owner, content, "context");
    db.maintenance();
    expect(() => db.content.attach(owner, content, "new")).toThrow(/missing/);
  });
  it("does not publish notifications before commit or for rejected transactions", async () => {
    const { db } = open();
    const seen: string[] = [];
    db.subscribe((e) => seen.push(e.eventId));
    db.transaction(() => {
      db.audit.record({
        owner,
        eventType: "test",
        notification: { type: "visible" },
      });
      expect(seen).toEqual([]);
    });
    await Promise.resolve();
    expect(seen).toHaveLength(1);
    expect(() =>
      db.transaction(() => {
        db.audit.record({
          owner,
          eventType: "bad",
          notification: { type: "bad" },
        });
        throw Error();
      }),
    ).toThrow();
    await Promise.resolve();
    expect(seen).toHaveLength(1);
  });
});
