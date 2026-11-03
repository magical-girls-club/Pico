import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  ActorRef,
  JsonObject,
  Revision,
} from "../../src/contracts/common.js";
import type { ToolDescriptor } from "../../src/contracts/tool.js";
import { digestJson } from "../../src/codec/digest.js";
import { openPersistence } from "../../src/persistence/index.js";
import { ToolDispatcher } from "../../src/plugins/tool-dispatcher.js";

const dirs: string[] = [];
const stores: ReturnType<typeof openPersistence>[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function descriptor(name: string): ToolDescriptor {
  const owner = { moduleId: "test", entityType: "tool", entityId: name };
  const schema = { type: "object", additionalProperties: false };
  return {
    toolId: `test.${name}`,
    owner,
    name,
    description: name,
    inputSchema: schema as JsonObject,
    schema: {
      owner,
      schemaId: `${name}.v1`,
      revision: "1" as Revision,
      dialect: "json-schema-draft-07",
      digest: digestJson(schema),
    },
    source: "runtime",
    target: { kind: "runtime", handlerId: name },
    resultMaxBytes: 1024,
    runWithinMs: 1000,
  };
}

describe("model tool visibility defaults", () => {
  it("uses modelVisibleByDefault unless app settings explicitly override it", () => {
    const dir = mkdtempSync(join(tmpdir(), "pico-tool-visible-"));
    dirs.push(dir);
    const persistence = openPersistence({ path: join(dir, "runtime.sqlite") });
    stores.push(persistence);
    const settings: Record<string, boolean> = {};
    const dispatcher = new ToolDispatcher(persistence, {} as never, {
      runtime: async () => {
        throw new Error("unused");
      },
      executor: async () => {
        throw new Error("unused");
      },
      mcp: async () => {
        throw new Error("unused");
      },
      visible: (_thread, _actor: ActorRef, tool, defaultVisible) =>
        settings[tool.name] ?? defaultVisible,
    });
    dispatcher.register(descriptor("hidden_by_default"), false);
    dispatcher.register(descriptor("visible_by_default"), true);
    const actor: ActorRef = { kind: "user", principalId: "test" };
    const names = () =>
      dispatcher.freezeTools("thread", actor).map((row) => row.modelTool.name);

    expect(names()).toEqual(["visible_by_default"]);
    settings.hidden_by_default = true;
    settings.visible_by_default = false;
    expect(names()).toEqual(["hidden_by_default"]);
  });
});
