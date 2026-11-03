import type {
  CommandContext,
  SourceRef,
  ThreadId,
} from "../contracts/common.js";
import type { PluginRuntime, PluginServices } from "./contracts.js";
import { digestJson } from "../codec/digest.js";

const pluginId = "pico.auto-title";
const defaults = new Set(["", "New Thread", "Untitled", "新对话", "新会话"]);

/** One durable title attempt per thread's first committed assistant response. */
export class AutoTitlePlugin {
  readonly runtime: PluginRuntime = {
    manifest: {
      pluginId,
      pluginVersion: "1.0.0",
      hostApi: { name: "pico.plugin-host", major: 1 },
      entrypoints: { runtime: "builtin:auto-title" },
      capabilities: ["model.calls.auxiliary", "threads.rename"],
      stateSchemas: [],
      modelCalls: [{ purpose: "thread.auto_title", selectionMode: "thread" }],
    },
  };
  private readonly repo;
  constructor(private readonly services: PluginServices) {
    this.repo = services.repository(pluginId);
  }
  async onAssistantCommitted(input: {
    threadId: string;
    invocationId: string;
    firstUserMessage?: string;
    text: string;
  }): Promise<void> {
    if (!input.firstUserMessage?.trim() || !input.text.trim()) return;
    const threadId = input.threadId as ThreadId,
      thread = this.services.threads().get(threadId);
    if (thread.kind !== "found" || !defaults.has(thread.value.title)) return;
    const key = `title/${threadId}`,
      prior = this.repo.get<{ invocationId: string; status: string }>(key);
    if (prior) return;
    const state = { invocationId: input.invocationId, status: "pending" };
    try {
      this.services.persistence.transaction(() => {
        if (!this.repo.get(key)) this.repo.put(key, state, null);
      });
    } catch {
      return;
    }
    if (
      this.repo.get<{ invocationId: string }>(key)?.value.invocationId !==
      input.invocationId
    )
      return;
    const sources: SourceRef[] = [
      {
        owner: {
          moduleId: "runtime",
          entityType: "thread",
          entityId: threadId,
        },
        itemId: `first-user:${input.invocationId}`,
        digest: digestJson(input.firstUserMessage),
      },
      {
        owner: {
          moduleId: "runtime",
          entityType: "thread",
          entityId: threadId,
        },
        itemId: `assistant:${input.invocationId}`,
        digest: digestJson(input.text),
      },
    ];
    const ctx: CommandContext = {
      operationId: `auto-title:${threadId}:${input.invocationId}:0`,
      actor: { kind: "runtime", principalId: pluginId },
      receiverAuthority: this.services.persistence.authority,
      requiredContract: { name: "pico.plugin-host", major: 1 },
    };
    let title = "";
    for (let attempt = 0; attempt < 2 && !title; attempt++) {
      try {
        const completion = await this.services.auxModel.invoke({
          ctx,
          pluginId,
          purpose: "thread.auto_title",
          selection: thread.value.modelSelection,
          prompt: `Write a concise thread title of at most 72 characters. Return only the title. Use the user's first message and the assistant's first substantive response. Do not add quotes or markdown.\n\nUser: ${input.firstUserMessage.slice(0, 6000)}\n\nAssistant: ${input.text.slice(0, 6000)}`,
          sources,
          operationId: `auto-title:${threadId}:${input.invocationId}:${attempt}`,
        });
        title = completion.text
          .trim()
          .replace(/^['"“”]+|['"“”]+$/g, "")
          .replace(/\s+/g, " ")
          .slice(0, 72);
      } catch {
        /* keep the durable claim; replay must not duplicate auxiliary calls */
      }
    }
    if (title) {
      const current = this.services.threads().get(threadId);
      if (current.kind === "found" && defaults.has(current.value.title))
        this.services
          .threads()
          .rename(
            {
              ...ctx,
              operationId: `auto-title-rename:${threadId}:${input.invocationId}`,
            },
            { threadId, title, expectedRevision: current.value.revision },
          );
    }
    const claim = this.repo.get<{ invocationId: string; status: string }>(key);
    if (claim)
      this.repo.put(
        key,
        { ...claim.value, status: title ? "completed" : "failed" },
        claim.revision,
      );
  }
}
