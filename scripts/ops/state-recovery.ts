import {
  backupNewStateRoot,
  readRecoveryIsolation,
  restoreNewStateRoot,
} from "../../src/persistence/offline-recovery.js";

function value(name: string) {
  const prefix = `--${name}=`;
  const arg = process.argv.slice(3).find((item) => item.startsWith(prefix));
  if (!arg) throw new Error(`missing_${name}`);
  return arg.slice(prefix.length);
}

try {
  const action = process.argv[2];
  if (action === "backup") {
    const result = backupNewStateRoot({
      sourceRoot: value("source"),
      destination: value("destination"),
    });
    process.stdout.write(
      `${JSON.stringify({ backupDigest: result.backupDigest, files: result.entries.length, format: result.format })}\n`,
    );
  } else if (action === "restore") {
    const result = restoreNewStateRoot({
      backupDirectory: value("backup"),
      destinationRoot: value("destination"),
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else if (action === "inspect") {
    const result = readRecoveryIsolation(value("root"));
    process.stdout.write(
      `${JSON.stringify(result ?? { phase: "not-restored" })}\n`,
    );
  } else {
    throw new Error(
      "usage: state-recovery.ts backup --source=<new-root> --destination=<new-backup> | restore --backup=<backup> --destination=<new-root> | inspect --root=<root>",
    );
  }
} catch (error) {
  const message = error instanceof Error ? error.message : "operation_failed";
  process.stderr.write(`offline recovery failed: ${message}\n`);
  process.exitCode = 1;
}
