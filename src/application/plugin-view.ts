import type { PluginHost } from "../plugins/host.js";
/** Adapts public contribution records to the unchanged WebUI contract. */
export function pluginView(host: PluginHost) {
  const catalog = host.uiCatalog(),
    contributions = host.catalogContributions();
  const entries = catalog.entries;
  return {
    catalog: host.catalog(),
    uiEntries: host.getUiEntries(),
    contributions,
    errors: [],
    ui: [
      ...contributions.flatMap(({ ownerPluginId, contributions: value }) =>
        (value.ui ?? [])
          .filter((item) => item.command)
          .map((item) => ({ ...item, pluginId: ownerPluginId })),
      ),
      ...entries
        .filter((item) => item.slot)
        .map((item) => ({
          id: item.id ?? item.entryId,
          label: item.label,
          slot: item.slot,
          entry: item.entry ?? item.entryId,
          pluginId: item.pluginId,
          ...(item.description ? { description: item.description } : {}),
          ...(item.component ? { component: item.component } : {}),
          ...(item.supportsPopover === undefined
            ? {}
            : { supportsPopover: item.supportsPopover }),
          ...(item.toolNames ? { toolNames: item.toolNames } : {}),
          ...(item.providers ? { providers: item.providers } : {}),
        })),
    ],
    pages: catalog.pages.map((page) => ({
      id: page.id,
      label: page.label,
      pluginId: page.ownerPluginId,
      entry:
        page.entryId ??
        entries.find(
          (item) =>
            item.pluginId === page.ownerPluginId && item.page?.id === page.id,
        )?.entryId ??
        "webui",
      ...(page.group ? { group: page.group } : {}),
      ...(page.externalAuthOrigins
        ? { externalAuthOrigins: page.externalAuthOrigins }
        : {}),
    })),
    themes: contributions.flatMap(({ ownerPluginId, contributions: value }) =>
      (value.themes ?? []).map((theme) => ({
        ...theme,
        id: `${ownerPluginId}:${theme.id}`,
        pluginId: ownerPluginId,
      })),
    ),
    providers: contributions.flatMap(
      ({ contributions: value }) => value.providerTypes ?? [],
    ),
    pipelines: catalog.pipelines.map((item) => ({
      stage: item.stage,
      pluginId: item.ownerPluginId,
      order: item.order,
    })),
  };
}
