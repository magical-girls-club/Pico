import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { SQLitePersistence } from "../../src/persistence/index.js";
import { SessionAuth } from "../../src/server/auth.js";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
it("preserves valid sessions across restart but fences token rotation, expiry and logout", () => {
  const root = mkdtempSync(join(tmpdir(), "pico-auth-"));
  dirs.push(root);
  const path = join(root, "runtime.sqlite");
  let now = 100;
  let db = new SQLitePersistence({ path });
  const key = "a".repeat(32);
  let auth = new SessionAuth(db, key, () => now);
  const authority = auth.authorityToken();
  expect(
    JSON.parse(Buffer.from(authority, "base64url").toString("utf8")),
  ).toEqual(db.authority);
  expect(auth.acceptsAuthority(authority)).toBe(true);
  expect(auth.acceptsAuthority(undefined)).toBe(false);
  expect(auth.acceptsAuthority(`${authority}.stale`)).toBe(false);
  expect(auth.login("wrong", "local")).toBeUndefined();
  const session = auth.login(key, "local")!;
  const cookie = `pico_session=${session}`;
  expect(auth.actor(cookie)?.principalId).toBe("owner");
  db.close();
  db = new SQLitePersistence({ path });
  auth = new SessionAuth(db, key, () => now);
  expect(auth.actor(cookie)?.principalId).toBe("owner");
  expect(
    new SessionAuth(db, "b".repeat(32), () => now).actor(cookie),
  ).toBeUndefined();
  auth.logout(cookie);
  expect(auth.actor(cookie)).toBeUndefined();
  const expired = `pico_session=${auth.login(key, "local")!}`;
  now += 12 * 3600_000 + 1;
  expect(auth.actor(expired)).toBeUndefined();
  auth.maintenance();
  db.close();
});
