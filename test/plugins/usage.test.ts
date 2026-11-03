import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { CommandContext, JsonObject } from "../../src/contracts/common.js";
import type {
  PluginHttpRequest,
  PluginServices,
} from "../../src/plugins/contracts.js";
import { UsagePlugin } from "../../src/plugins/usage.js";
import { openPersistence } from "../../src/persistence/index.js";

describe("Usage plugin", () => {
  it("reports source usage and estimates cost only when token counts and rates are known", () => {
    const dir = mkdtempSync(join(tmpdir(), "pico-usage-")),
      persistence = openPersistence({ path: join(dir, "runtime.sqlite") }),
      services = {
        persistence,
        repository: (id: string) => persistence.owner(`plugin.${id}`),
        modelsUsage: () => [
          {
            invocationId: "i1",
            owner: {
              moduleId: "runtime",
              entityType: "thread",
              entityId: "t1",
            },
            selection: { instanceId: "p1", modelId: "m1" },
            purpose: "thread.primary",
            primary: true,
            usage: {
              inputTokens: 1000000,
              outputTokens: 500000,
              totalTokens: 1500000,
            },
            createdAt: "2026-11-03T00:00:00.000Z",
          },
          {
            invocationId: "i2",
            owner: {
              moduleId: "runtime",
              entityType: "thread",
              entityId: "t2",
            },
            selection: { instanceId: "p1", modelId: "m1" },
            purpose: "thread.primary",
            primary: true,
            usage: { inputTokens: 100 },
            createdAt: "2026-11-03T00:01:00.000Z",
          },
        ],
      } as unknown as PluginServices,
      plugin = new UsagePlugin(services),
      ctx: CommandContext = {
        operationId: "rate-1",
        actor: { kind: "user", principalId: "user-1" },
        receiverAuthority: persistence.authority,
        requiredContract: { name: "pico.plugin-host", major: 1 },
      };
    const route = plugin.runtime.routes!.find((x) => x.path === "/rates")!,
      request: PluginHttpRequest = {
        method: "PUT",
        path: "/rates",
        actor: ctx.actor,
        params: {},
        query: {},
        body: {
          providerId: "p1",
          modelId: "m1",
          currency: "USD",
          inputPerMillion: 2,
          outputPerMillion: 4,
        } as JsonObject,
        context: ctx,
      };
    try {
      const rate = route.handle(request) as { kind: string };
      expect(rate.kind).toBe("committed");
      const reportRoute = plugin.runtime.routes!.find(
          (x) => x.path === "/report",
        )!,
        report = reportRoute.handle({
          ...request,
          method: "GET",
          path: "/report",
          query: { threadId: "t1" },
          body: {},
        }) as {
          rows: Array<{ cost: number | null }>;
          totals: { calls: number; estimatedCost: number; costKnown: number };
        };
      expect(report.rows).toHaveLength(1);
      expect(report.rows[0]?.cost).toBe(4);
      expect(report.totals).toMatchObject({
        calls: 1,
        estimatedCost: 4,
        costKnown: 1,
      });
    } finally {
      persistence.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
