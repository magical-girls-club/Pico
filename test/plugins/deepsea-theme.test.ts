import { describe, expect, it } from "vitest";
import { THEME_ROLE_SCHEMA } from "../../src/compat/theme-role-schema.js";
import { themeRoleCoverageErrors } from "../../src/compat/plugin-theme.js";
import { DeepseaThemePlugin } from "../../src/plugins/deepsea-theme.js";

describe("Deepsea theme compatibility contribution", () => {
  it("retains the original palette, complete role coverage, and registered UI assets", () => {
    const runtime = new DeepseaThemePlugin().runtime;
    const theme = runtime.contributions?.themes?.[0];
    expect(theme).toMatchObject({
      id: "deepsea-blue-glass",
      label: "Deepsea Blue Glass",
      appearance: "light",
      background: { entry: "webui", path: "assets/deepsea-background.svg" },
      brandIcon: { entry: "webui", path: "assets/deepseek-whale.svg" },
      brandLabel: "deepseek-theme",
      coverage: "complete",
    });
    expect(theme && themeRoleCoverageErrors(theme)).toEqual([]);
    expect(theme?.inheritRoles).toContain("--pico-tool-success-surface");
    expect(
      Object.keys(theme?.variables ?? {}).length +
        (theme?.inheritRoles?.length ?? 0),
    ).toBe(THEME_ROLE_SCHEMA.length);
    expect(theme?.variables["--pico-material-backdrop"]).toBe("blur(22px)");
    expect(theme?.variables["--pico-accent"]).toBe("#4176e6");
    expect(runtime.contributions?.ui?.[0]).toMatchObject({
      entryId: "webui",
      id: "deepsea-theme",
      placement: "theme-settings",
    });
  });
});
