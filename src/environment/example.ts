import type { Persistence } from "../contracts/persistence.js";
import { EnvironmentConfigRepository, environmentRef } from "./config.js";
import { createEnvironmentRuntime } from "./factory.js";

/** Root HTTP integration: create config CRUD, build the typed factory and hand out a client. */
export async function openConfiguredEnvironment(input: {
  persistence: Persistence;
  environmentId: string;
  resolveSecret(ref: string): Promise<string | undefined>;
}) {
  const configs = new EnvironmentConfigRepository(
    input.persistence.owner("environment.config"),
  );
  const config = configs.get(input.environmentId as never);
  if (!config) throw new Error("environment.config_not_found");
  const runtime = await createEnvironmentRuntime(config, {
    persistence: input.persistence,
    resolveSecret: input.resolveSecret,
    operationJournalPath: ".pico-rewrite/environment-operations.sqlite",
  });
  const access = await runtime.lifecycle.ensureAvailable(
    environmentRef(config),
  );
  return {
    client: access.client,
    release: access.release,
    close: runtime.close,
    configs,
  };
}
