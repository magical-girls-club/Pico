import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { ExecutorAgent } from "../../src/executor/agent.js";
import { ExecutorClient } from "../../src/executor/client.js";
import { executionIntentDigest } from "../../src/executor/codec.js";
import { ExecutorToolTransport } from "../../src/executor/transport.js";
import { SQLitePersistence } from "../../src/persistence/index.js";
import { digestJson } from "../../src/codec/digest.js";
import type { FixedToolCall } from "../../src/contracts/tool.js";

const enabled = process.env.PICO_EXECUTOR_HTTP_TESTS === "1";
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

it.skipIf(!enabled)(
  "HTTP API registers, submits, queries and acknowledges over a real listener",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "pico-agent-http-"));
    dirs.push(dir);
    await writeFile(join(dir, "download.txt"), "workspace download bytes");
    let version = "0.1.0";
    const updater = {
      currentVersion: async () => version,
      apply: async (_operationId: string, next: string) => {
        version = next;
      },
      rollback: async (_operationId: string, old: string) => {
        version = old;
      },
      restart: async () => undefined,
      observedVersion: async () => version,
    };
    const agent = new ExecutorAgent(
      {
        ledgerPath: join(dir, "agent.sqlite"),
        workspaceRoot: dir,
        filesystemMode: "host",
        token: "http-test-token",
      },
      undefined,
      updater,
    );
    try {
      const address = await agent.listen("127.0.0.1", 0);
      const client = new ExecutorClient(
        `http://${address!.host}:${address!.port}`,
        "http-test-token",
      );
      const info = await client.info();
      const binding = await client.register("http-register", {
        installationId: "runtime-http",
        recoveryEpoch: "epoch-http",
      });
      const identity = {
        authority: info.authority,
        producerSlot: binding.producerSlot,
        producerEpoch: binding.producerEpoch,
        submissionSeq: "0",
      };
      const workspace = {
        authority: info.authority,
        workspaceId: "http-w",
        configurationRevision: "1",
        location: {
          pathFlavor:
            process.platform === "win32"
              ? ("windows" as const)
              : ("posix" as const),
          rootPath: dir,
        },
        filesystemMode: "host" as const,
        relativeWorkingDirectory: ".",
      };
      const download = await client.readWorkspaceFile(
        workspace,
        "download.txt",
      );
      expect(Buffer.from(download.bytes).toString()).toBe(
        "workspace download bytes",
      );
      const intent = {
        operationId: "http-submit",
        identity,
        executionId: "http-execution",
        tool: "shell",
        schemaId: "shell.v1",
        workspace,
        actualArguments: { command: "printf http-ok" },
        limits: {
          startWithinMs: 5000,
          runWithinMs: 5000,
          semanticResultMaxBytes: "10000",
          diagnosticOutputMaxBytes: "10000",
        },
      };
      const accepted = await client.submit({
        ...intent,
        inputDigest: executionIntentDigest(intent),
      });
      expect(accepted.status).toBe("pending");
      let reply: any;
      for (let i = 0; i < 100; i++) {
        reply = await client.query(identity);
        if (reply.value?.receipt?.terminal) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(reply.value.receipt.status).toBe("completed");
      const ack = await client.acknowledge(
        identity,
        reply.value.receipt.terminal,
        "http-ack",
      );
      expect(ack.ackState).toBe("acknowledged");
      const update = await fetch(
        new URL("/update", `http://${address!.host}:${address!.port}`),
        {
          method: "POST",
          headers: {
            authorization: "Bearer http-test-token",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            operationId: "http-update",
            targetVersion: "0.2.0",
            expectedRevision: "1",
          }),
        },
      );
      expect(update.status).toBe(200);
      expect(((await update.json()) as any).phase).toBe("succeeded");
      const status = await fetch(
        new URL(
          "/update?operationId=http-update",
          `http://${address!.host}:${address!.port}`,
        ),
        { headers: { authorization: "Bearer http-test-token" } },
      );
      expect(((await status.json()) as any).targetVersion).toBe("0.2.0");
    } finally {
      await agent.close();
    }
  },
  15_000,
);

it.skipIf(!enabled)(
  "ExecutorToolTransport commits a real Agent HTTP terminal before ACK and recovers it without replay",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "pico-agent-transport-http-"));
    dirs.push(dir);
    const runtime = new SQLitePersistence({
      path: join(dir, "runtime.sqlite"),
    });
    const marker = join(dir, "effect.txt");
    const token = "transport-http-test-token";
    const agent = new ExecutorAgent({
      ledgerPath: join(dir, "agent.sqlite"),
      workspaceRoot: dir,
      filesystemMode: "host",
      token,
    });
    let transport: ExecutorToolTransport | undefined;
    try {
      const address = await agent.listen("127.0.0.1", 0);
      const client = new ExecutorClient(
        `http://${address!.host}:${address!.port}`,
        token,
      );
      const authority = agent.handshake().authority;
      const call: FixedToolCall = {
        executionId: "transport-http-execution",
        invocationId: "transport-http-invocation",
        batchId: "transport-http-batch",
        callId: "transport-http-call",
        actor: { principalId: "user", kind: "user" },
        threadId: "transport-http-thread" as any,
        tool: {
          toolId: "executor.shell",
          owner: { moduleId: "runtime", entityType: "tool", entityId: "shell" },
          name: "shell",
          description: "Run a shell command",
          inputSchema: { type: "object" },
          schema: {
            owner: {
              moduleId: "runtime",
              entityType: "tool",
              entityId: "shell",
            },
            schemaId: "shell.v1",
            revision: "1" as any,
            dialect: "json-schema",
            digest: digestJson({ shell: "v1" }),
          },
          source: "executor",
          target: { kind: "executor", name: "shell" },
          resultMaxBytes: 10000,
          runWithinMs: 5000,
        },
        actualArguments: {
          command: `printf x >> '${marker}'; printf transport-output`,
        },
        inputDigest: digestJson({ command: "transport-http" }),
      };
      transport = new ExecutorToolTransport({
        clientFor: () => client,
        workspace: {
          resolve: async () => ({
            authority,
            workspaceId: "transport-http-workspace",
            configurationRevision: "1",
            location: {
              pathFlavor: process.platform === "win32" ? "windows" : "posix",
              rootPath: dir,
            },
            filesystemMode: "host",
            relativeWorkingDirectory: ".",
          }),
        },
        persistence: runtime,
        runtimeAuthority: {
          installationId: "transport-http-runtime",
          recoveryEpoch: "epoch-1",
        },
        pollIntervalMs: 5,
        pollWithinMs: 5000,
        queryTimeoutMs: 5000,
      });

      const outcome = await transport.execute(
        call,
        new AbortController().signal,
      );
      expect(outcome.status).toBe("completed");
      const stored = runtime
        .owner("executor.transport")
        .get<any>(`intent:${call.executionId}`)!.value;
      expect(stored.state).toBe("terminal");
      expect(stored.ackPending).toBe(false);
      expect(stored.remoteReceipt.receiptRevision).toBe(
        stored.remoteReceipt.terminal.terminalRevision,
      );
      expect(stored.remoteEvidence.outputStreams[0].content).toBeDefined();

      const receiptView = await client.query(stored.request.identity);
      const receipt = receiptView.value.receipt;
      expect(receipt.ackState).toBe("acknowledged");
      expect(receipt.result.kind).toBe("transferred");
      expect(BigInt(receipt.receiptRevision)).toBe(
        BigInt(receipt.terminal.terminalRevision) + 1n,
      );
      expect(receipt.terminal).toEqual(stored.remoteReceipt.terminal);
      expect(await readFile(marker, "utf8")).toBe("x");

      const recovered = await transport.recover(
        call,
        new AbortController().signal,
      );
      expect(recovered).toMatchObject({
        certainty: "known",
        outcome: { status: "completed" },
      });
      expect(await readFile(marker, "utf8")).toBe("x");
      const acknowledgedAgain = await client.query(stored.request.identity);
      expect(acknowledgedAgain.value.receipt.terminal).toEqual(
        receipt.terminal,
      );
    } finally {
      transport?.close();
      await agent.close();
      runtime.close();
    }
  },
  15_000,
);
