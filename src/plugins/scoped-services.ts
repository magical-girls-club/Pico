import { DomainError } from "../codec/errors.js";
import type { CommandContext, Revision } from "../contracts/common.js";
import type { PluginStatePort, PluginServices } from "./contracts.js";

function scopeError(pluginId: string): DomainError {
  return new DomainError(
    "forbidden",
    "plugin.scope_violation",
    `Plugin ${pluginId} cannot access another plugin's scope.`,
  );
}

function unavailable(pluginId: string, capability: string): DomainError {
  return new DomainError(
    "forbidden",
    "plugin.capability_unavailable",
    `Plugin ${pluginId} does not have the ${capability} capability.`,
  );
}

/** Build the per-plugin services object used by both factories and PluginHost. */
export function scopePluginServices(
  root: PluginServices,
  pluginId: string,
  options: { providerAdapters?: PluginServices["providerAdapters"] } = {},
): PluginServices {
  const assertPlugin = (requested: string) => {
    if (requested !== pluginId) throw scopeError(pluginId);
  };
  const state: PluginStatePort = {
    get: <T = unknown>(requested: string, key: string) => {
      assertPlugin(requested);
      return root.state.get<T>(pluginId, key);
    },
    list: <T = unknown>(requested: string, prefix?: string) => {
      assertPlugin(requested);
      return root.state.list<T>(pluginId, prefix);
    },
    put: <T>(
      ctx: CommandContext,
      input: {
        pluginId: string;
        key: string;
        schemaId: string;
        value: T;
        expectedRevision?: Revision | null;
      },
    ) => {
      assertPlugin(input.pluginId);
      return root.state.put(ctx, { ...input, pluginId });
    },
    delete: (
      ctx: CommandContext,
      input: { pluginId: string; key: string; expectedRevision: Revision },
    ) => {
      assertPlugin(input.pluginId);
      return root.state.delete(ctx, { ...input, pluginId });
    },
  };
  const persistence: PluginServices["persistence"] = {
    authority: root.persistence.authority,
    transaction: (action) => root.persistence.transaction(action),
    audit: {
      record(input) {
        if (
          input.owner.moduleId !== pluginId &&
          input.owner.moduleId !== `plugin.${pluginId}`
        )
          throw scopeError(pluginId);
        return root.persistence.audit.record(input);
      },
    },
    owner(namespace) {
      if (namespace !== `plugin:${pluginId}`) throw scopeError(pluginId);
      return root.persistence.owner(namespace);
    },
    content: {
      put: () => {
        throw unavailable(pluginId, "content.write");
      },
      read: () => {
        throw unavailable(pluginId, "content.read");
      },
      attach: () => {
        throw unavailable(pluginId, "content.attach");
      },
      release: () => {
        throw unavailable(pluginId, "content.release");
      },
    },
    notificationCursor: () => {
      throw unavailable(pluginId, "notifications.read");
    },
    notifications: () => {
      throw unavailable(pluginId, "notifications.read");
    },
    subscribe: () => {
      throw unavailable(pluginId, "notifications.subscribe");
    },
    close: () => {
      throw unavailable(pluginId, "persistence.close");
    },
  };

  const {
    modelRegistrations: _modelRegistrations,
    providerAdapters: _providerAdapters,
    ...rootServices
  } = root;
  return {
    ...rootServices,
    persistence,
    state,
    repository(requested) {
      assertPlugin(requested);
      return root.repository(pluginId);
    },
    ...(options.providerAdapters
      ? { providerAdapters: options.providerAdapters }
      : {}),
  };
}
