import { describe, expect, it } from "vitest";
import {
  decideSyncFrame,
  isUtf16Boundary,
  safeUtf16ChunkBoundary,
} from "../../src/web/notification-cursor.js";
const cursor = { journalId: "j1", sequence: "7" };
describe("notification cursor replay", () => {
  it("applies the next event then advances only through its cursor", () => {
    expect(
      decideSyncFrame(cursor, {
        kind: "event",
        notification: {
          eventId: "e8",
          cursor: { journalId: "j1", sequence: "8" },
          contract: { name: "pico.web.notifications", major: 1 },
          owner: {},
          entityRevision: "2",
          change: { type: "thread.updated" },
        },
      }),
    ).toMatchObject({ kind: "apply", cursor: { sequence: "8" } });
  });
  it("rejects sequence gaps and old journal generations", () => {
    expect(
      decideSyncFrame(cursor, {
        kind: "event",
        notification: {
          eventId: "e9",
          cursor: { journalId: "j1", sequence: "9" },
          contract: { name: "pico.web.notifications", major: 1 },
          owner: {},
          entityRevision: "2",
          change: {},
        },
      }),
    ).toMatchObject({ kind: "resync", reason: "sequence_gap" });
    expect(
      decideSyncFrame(cursor, {
        kind: "watermark",
        through: { journalId: "j2", sequence: "8" },
      }),
    ).toMatchObject({ kind: "resync", reason: "cursor_mismatch" });
  });
  it("advances over a server watermark and ignores duplicate events", () => {
    const next = decideSyncFrame(cursor, {
      kind: "watermark",
      through: { journalId: "j1", sequence: "9" },
    });
    expect(next).toMatchObject({ kind: "advance", cursor: { sequence: "9" } });
    expect(
      decideSyncFrame(
        { journalId: "j1", sequence: "9" },
        {
          kind: "event",
          notification: {
            eventId: "e9",
            cursor: { journalId: "j1", sequence: "9" },
            contract: { name: "pico.web.notifications", major: 1 },
            owner: {},
            entityRevision: "2",
            change: {},
          },
        },
      ),
    ).toEqual({ kind: "ignore" });
  });
});
describe("UTF-16 ranges", () => {
  it("keeps offsets in JS code units and rejects surrogate-pair splits", () => {
    const text = "a😀b";
    expect(text.length).toBe(4);
    expect(isUtf16Boundary(text, 1)).toBe(true);
    expect(isUtf16Boundary(text, 2)).toBe(false);
    expect(isUtf16Boundary(text, 3)).toBe(true);
  });
});
