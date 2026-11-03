import { describe, expect, it } from "vitest";
import { createAuthorityApi } from "../../src/web/api.js";

const response = (authority: string, body: unknown = {}) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      "content-type": "application/json",
      "x-pico-authority": authority,
    },
  });

describe("authority pinned web API", () => {
  it("pins from the handshake and attaches the same expected authority to writes", async () => {
    const seen: Array<{ path: string; expected?: string }> = [];
    const api = createAuthorityApi(async (input, init) => {
      const path = String(input);
      const expected = new Headers(init?.headers).get(
        "x-pico-expected-authority",
      );
      seen.push({ path, ...(expected ? { expected } : {}) });
      return path === "/api/auth/status"
        ? response("authority-one", { authority: "authority-one" })
        : response("authority-one", { saved: true });
    });

    await api("/api/projects");
    await api("/api/projects/one", { method: "PUT", body: "{}" });
    expect(api.authority()).toBe("authority-one");
    expect(seen).toEqual([
      { path: "/api/auth/status", expected: undefined },
      { path: "/api/projects", expected: undefined },
      { path: "/api/projects/one", expected: "authority-one" },
    ]);
  });

  it("freezes after an authority change and never sends later writes", async () => {
    let current = "authority-one";
    const writes: string[] = [];
    const api = createAuthorityApi(async (input, init) => {
      const path = String(input);
      if (path === "/api/auth/status")
        return response(current, { authority: current });
      if ((init?.method ?? "GET") === "PUT")
        writes.push(
          new Headers(init?.headers).get("x-pico-expected-authority") ??
            "missing",
        );
      return response(current);
    });

    await api("/api/projects");
    current = "authority-two";
    await expect(api("/api/projects")).rejects.toMatchObject({
      code: "AUTHORITY_CHANGED",
    });
    expect(api.isFrozen()).toBe(true);
    await expect(
      api("/api/projects/one", { method: "PUT", body: "{}" }),
    ).rejects.toMatchObject({ code: "AUTHORITY_CHANGED" });
    expect(writes).toEqual([]);
  });
});
