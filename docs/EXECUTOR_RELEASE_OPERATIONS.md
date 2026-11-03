# Executor release operations (new data format)

This procedure applies to the rewritten Agent only. Runtime state defaults to `data/runtime`; its managed Agent releases are stored under `data/runtime/agents/<environmentId>/`. The private legacy snapshot at `data/archive/legacy-20261103T040538Z/` is not a release input.

## Build a release

Build a standalone Agent bundle and immutable release catalog:

```sh
node scripts/build-executor-release.mjs
```

The build hashes the source inputs, embeds a version such as `0.3.0-rewrite+<12 hex>`, and writes:

- `dist/executor/releases/<version>/main.mjs`
- `dist/executor/releases/<version>/manifest.json`
- `dist/executor/main.mjs` and `dist/executor/manifest.json` as the selected artifact

The manifest records the source hash, SHA-256 of the bundle, byte count, and version. The release updater rechecks the manifest and artifact digest before installing anything.

To build an OCI image without starting a container:

```sh
sh scripts/build-executor-image.sh pico-executor:local
```

The image starts with the newest bundled release in its catalog. Managed containers mount the configured release catalog read-only at `/opt/pico/releases` so later catalog additions can be applied through the same updater.

## Host installation and update

Application code should call `prepareManagedExecutor({ stateDirectory, environmentId, sourceArtifact?, releaseCatalog? })`. It verifies and installs the selected bundle under `stateDirectory/agents/<environmentId>/current/main.mjs`, then returns the path and updater/version command arrays for the environment configuration. It never starts the Agent. Host lifecycle update should stop the managed child, run the updater, restart it, and verify `agentVersion` from the live `/info` handshake.

The updater command accepts these forms, with absolute paths recommended for managed environments:

```sh
node scripts/executor-release.mjs --directory=/path/to/agents/<environmentId> --catalog=/path/to/releases version
node scripts/executor-release.mjs --directory=/path/to/agents/<environmentId> --catalog=/path/to/releases apply <operation-id> <version>
node scripts/executor-release.mjs --directory=/path/to/agents/<environmentId> --catalog=/path/to/releases rollback <operation-id> <version>
```

`apply` and `rollback` take a stable operation ID and target version. The updater serializes changes with one owner lock, records an operation receipt before changing the active pointer, verifies SHA-256, fsyncs staged files, and atomically replaces the `current` symlink. It keeps the current and rollback versions protected and prunes older installed releases. Failed validation leaves the active version unchanged. A repeated operation ID must have the same action and target version.

Do not edit or replace `current` manually. To recover a failed rollout, inspect `release-pointer.json` and `.operations/` in the Agent directory, then issue a new rollback operation to the protected `rollbackVersion`. Verify the live Agent `/info` version after restart.

## Backup and restore

The offline helper only accepts a stopped, new-format Runtime data root. Stop the application and every managed Agent through their lifecycle first. The helper takes the same `runtime.sqlite.owner.lock` used by the application and any other `*.owner.lock` files found under the root. If an owner is live, the operation refuses to proceed. It checkpoints and checks the application database, refuses legacy `canonical_records` data, and rejects symlinks that escape the root. Relative in-root symlinks, such as an Agent's `current` release pointer, are preserved.

Create a new backup directory and restore into a new, nonexistent data root:

```sh
npx tsx scripts/ops/state-recovery.ts backup \
  --source=/path/to/data/runtime \
  --destination=/path/to/backups/pico-2026-11-03

npx tsx scripts/ops/state-recovery.ts restore \
  --backup=/path/to/backups/pico-2026-11-03 \
  --destination=/path/to/restore/data/runtime

npx tsx scripts/ops/state-recovery.ts inspect \
  --root=/path/to/restore/data/runtime
```

The backup is published by same-directory rename and is never allowed to replace an existing destination. Its `manifest.json` lists every file, directory, and symlink in the payload with SHA-256 digests and permissions; restore validates the manifest and exact payload before creating anything. The payload includes the application database and content blobs, the encrypted secrets rows and `secret-master.key`, plus data-root-local Agent and Environment state. It does not include external workspace directories or the independent state of a remote Agent. Those require their own stopped-state backup procedures.

Restore preserves the installation ID so existing `ContentRef.storeId` values remain valid, but creates a new `recoveryEpoch` and `journalId`, clears old notification/outbox state, and resets notification counters. It writes `.pico-recovery-required.json` and matching SQLite `restore_isolation` metadata. Runtime startup must validate both and quarantine restored Threads before normal recovery: pending model/tool effects are never replayed automatically; unresolved effects remain unknown or blocked. Do not remove the marker or edit the SQLite metadata to resume execution. Use the Runtime-owned recovery path to inspect restored Threads and explicitly continue work; a Thread with an unknown tool batch stays blocked until that effect is resolved.

After the Runtime gate reports the restored state isolated, verify the installed Agent release and workspace bindings separately. The backup is not proof that an external workspace or remote Agent was backed up or restored.

This document describes the new rewrite format only. It does not authorize deploying, restarting, or migrating any existing service or legacy data.
