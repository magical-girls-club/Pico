import type {
  PromptProjectionPort,
  ContinuationPort,
} from "../runtime/contracts.js";
import type { PluginServices, PluginRuntime } from "./contracts.js";
import type { PluginHostPort } from "./host.js";
import type { PermissionService } from "./permissions.js";
import type { SourceRef } from "../contracts/common.js";
import { digestJson } from "../codec/digest.js";
import { GoalPlugin, type GoalState } from "./goal.js";
import { TodoPlugin } from "./todo.js";
import { GlobalMemoryPlugin } from "./global-memory.js";
import { PermissionsPlugin } from "./permissions-plugin.js";
import { VisionPlugin } from "./vision.js";
import { OpenAiProviderPlugin } from "./openai-provider.js";
import { ChatGptPlanPlugin } from "./chatgpt-plan.js";
import { AutoTitlePlugin } from "./auto-title.js";
import { ModelParametersPlugin } from "./model-parameters.js";
import { DeepseaThemePlugin } from "./deepsea-theme.js";
import { ProjectContextPlugin } from "./project-context.js";
import { UsagePlugin } from "./usage.js";
import { CollaborationPlugin } from "./collaboration.js";
import { RollingContextPlugin } from "./rolling-context.js";
import {
  McpManagementPlugin,
  QqManagementPlugin,
} from "./integration-management.js";
import { createCompanionPlugins } from "./companions.js";
import { scopePluginServices } from "./scoped-services.js";

/** Builtin set currently implemented in this package. Parent owns host construction. */
export function createBuiltinPlugins(
  services: PluginServices,
  permissions: PermissionService = services.permissions as PermissionService,
) {
  const scoped = (pluginId: string) => scopePluginServices(services, pluginId);
  const goal = new GoalPlugin(scoped("pico.goal"));
  const todo = new TodoPlugin(scoped("pico.todo"));
  const globalMemory = new GlobalMemoryPlugin(scoped("pico.global-memory"));
  const permissionsPlugin = new PermissionsPlugin(
    scoped("pico.permissions"),
    permissions,
  );
  const vision = new VisionPlugin(scoped("pico.vision"));
  const autoTitle = new AutoTitlePlugin(scoped("pico.auto-title"));
  const modelParameters = new ModelParametersPlugin();
  const deepseaTheme = new DeepseaThemePlugin();
  const projectContext = new ProjectContextPlugin(
    scoped("pico.project-context"),
  );
  const usage = new UsagePlugin(scoped("pico.usage"));
  const rolling = new RollingContextPlugin(scoped("pico.rolling-context"));
  const collaboration =
    services.spawnThread && services.relationships
      ? new CollaborationPlugin(scoped("pico.collaboration"))
      : undefined;
  const mcpManagement = services.integrations?.mcpAdmin
    ? new McpManagementPlugin(scoped("pico.mcp"))
    : undefined;
  const qqManagement = services.integrations?.qq
    ? new QqManagementPlugin(scoped("pico.qq-adapter"))
    : undefined;
  const openAiProvider =
    services.providerAdapters && services.modelCatalog
      ? new OpenAiProviderPlugin(scoped("pico.openai-provider"))
      : undefined;
  const chatGptPlan =
    services.providerAdapters &&
    services.modelCatalog &&
    services.secrets.replace
      ? new ChatGptPlanPlugin(scoped("pico.chatgpt-plan"))
      : undefined;
  const companions = createCompanionPlugins(services);
  const runtimes: PluginRuntime[] = [
    goal.runtime,
    todo.runtime,
    permissionsPlugin.runtime,
    globalMemory.runtime,
    vision.runtime,
    autoTitle.runtime,
    modelParameters.runtime,
    deepseaTheme.runtime,
    projectContext.runtime,
    usage.runtime,
    rolling.runtime,
    ...companions.runtimes,
    ...(collaboration ? [collaboration.runtime] : []),
    ...(mcpManagement ? [mcpManagement.runtime] : []),
    ...(qqManagement ? [qqManagement.runtime] : []),
    ...(openAiProvider ? [openAiProvider.runtime] : []),
    ...(chatGptPlan ? [chatGptPlan.runtime] : []),
  ];
  const continuation: ContinuationPort = {
    boundary: ({ threadId, closedInvocationId }) => {
      const key = `continuation/${threadId}/${closedInvocationId}`;
      const repo = services.repository("pico.goal");
      return services.persistence.transaction(() => {
        const prior = repo.get<{ required: boolean; sources: SourceRef[] }>(
          key,
        )?.value;
        if (prior) return structuredClone(prior);
        const storedGoal = services.state.get<GoalState>(
          "pico.goal",
          `thread/${threadId}`,
        );
        const value = storedGoal?.value;
        const required = value?.status === "active";
        const sources: SourceRef[] =
          required && value && storedGoal?.revision
            ? [
                {
                  owner: {
                    moduleId: "pico.goal",
                    entityType: "goal",
                    entityId: threadId,
                  },
                  itemId: storedGoal.revision,
                  digest: digestJson(value),
                },
              ]
            : [];
        const result = { required, sources };
        repo.put(key, result, null);
        return result;
      });
    },
  };
  const projection = (host: PluginHostPort): PromptProjectionPort => ({
    async project(input) {
      const contributions = await host.project(input);
      const goalStored = services.state.get<GoalState>(
        "pico.goal",
        `thread/${input.threadId}`,
      );
      const goalView = {
        goal: goalStored?.value ?? null,
        revision: goalStored?.revision ?? null,
      };
      const todoView = todo.list(input.threadId, false);
      const projected = [...contributions];
      if (goalView.goal && goalView.revision) {
        const value = goalView.goal;
        projected.push({
          owner: "pico.goal",
          placement: "before_history",
          text: [
            `Current Goal (${value.status}): ${value.text}`,
            value.constraints ? `Constraints: ${value.constraints}` : "",
            `Completion criteria: ${value.completionCriteria}`,
            value.blocker ? `Blocker: ${value.blocker}` : "",
            value.recentProgress.length
              ? `Recent progress:\n${value.recentProgress
                  .slice(-5)
                  .map((x) => `- ${x}`)
                  .join("\n")}`
              : "",
          ]
            .filter(Boolean)
            .join("\n"),
          sources: [
            {
              owner: {
                moduleId: "pico.goal",
                entityType: "goal",
                entityId: input.threadId,
              },
              itemId: goalView.revision,
              digest: digestJson(value),
            },
          ],
        });
      }
      if (
        todoView.revision &&
        (todoView.phases.length || todoView.tasks.length)
      ) {
        const value = { phases: todoView.phases, tasks: todoView.tasks };
        const open = [
          ...todoView.tasks,
          ...todoView.phases.flatMap((p) => p.tasks),
        ].filter((x) => x.status !== "done");
        projected.push({
          owner: "pico.todo",
          placement: "before_history",
          text: `Open Todos:\n${open
            .slice(0, 50)
            .map(
              (x) =>
                `- [${x.status}] ${x.title}${x.next_action ? ` — next: ${x.next_action}` : ""}${x.blocker ? ` — blocked: ${x.blocker}` : ""}`,
            )
            .join("\n")}`,
          sources: [
            {
              owner: {
                moduleId: "pico.todo",
                entityType: "todo",
                entityId: input.threadId,
              },
              itemId: todoView.revision,
              digest: digestJson(value),
            },
          ],
        });
      }
      return {
        systemAdditions: [],
        contributions: projected.map(
          ({ owner, placement, text, sources, toolResultMedia }) => ({
            owner,
            placement,
            text,
            sources,
            ...(toolResultMedia ? { toolResultMedia } : {}),
          }),
        ),
      };
    },
  });
  return {
    runtimes,
    plugins: {
      goal,
      todo,
      permissions: permissionsPlugin,
      globalMemory,
      vision,
      autoTitle,
      modelParameters,
      deepseaTheme,
      projectContext,
      usage,
      rolling,
      ...companions.plugins,
      ...(collaboration ? { collaboration } : {}),
      ...(mcpManagement ? { mcpManagement } : {}),
      ...(qqManagement ? { qqManagement } : {}),
      ...(openAiProvider ? { openAiProvider } : {}),
      ...(chatGptPlan ? { chatGptPlan } : {}),
    },
    projection,
    continuation,
    beforePrimaryModel: (
      input: Parameters<RollingContextPlugin["beforePrimaryModel"]>[0],
    ) => rolling.beforePrimaryModel(input),
    onAssistantCommitted: (
      input: Parameters<AutoTitlePlugin["onAssistantCommitted"]>[0],
    ) => autoTitle.onAssistantCommitted(input),
    permissions,
  };
}

export * from "./contracts.js";
export * from "./host.js";
export * from "./permissions.js";
export * from "./tool-dispatcher.js";
