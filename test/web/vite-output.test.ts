import { expect, it } from "vitest";
import { WEB_BUILD_OUTPUT_DIRECTORY } from "../../vite.config.js";
it("builds the WebUI under the rewrite output, never a dist directory", () => {
  expect(WEB_BUILD_OUTPUT_DIRECTORY).toBe(".build/client");
  expect(WEB_BUILD_OUTPUT_DIRECTORY.startsWith("dist/")).toBe(false);
});
