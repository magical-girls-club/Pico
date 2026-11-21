# Deploying the rewritten Pico Runtime

Run from the checkout as the user who will own the Runtime. Linux user systemd,
Node.js and npm are required.

```sh
npm run deploy:plan
npm run deploy -- --checks
npm run deploy -- --full --host 100.64.209.124 --port 4173
```

The plan compares deployable sources, including local changes and untracked
source files, with the last verified release. Checks build a snapshot without
starting Pico or changing Podman images. Full deployment builds an isolated
release, builds a release-tagged Executor image from that same source snapshot,
and starts `pico-runtime-rewrite.service` with the image configured. The host
and port default to the previous deployment, or to `127.0.0.1:4173` on the
first deployment. Each release gets its own image tag so a rollback keeps using
the prior image.

The default image build uses the deployment's Podman storage root
(`$PICO_DATA_DIRECTORY/podman`, unless `PICO_PODMAN_ROOT` is set) and requires
Podman. To use an image that is already present in that storage, set
`PICO_EXECUTOR_IMAGE` and pass `--skip-executor-image-build`; the deployer checks
that the image exists before stopping the current Runtime. The standalone
`npm run build:executor:image` command remains available for manual builds.
Set `PICO_DATA_DIRECTORY` before the first release to select a different data
directory. The deployment record fixes that directory for subsequent releases.

For a token protected deployment, provide `PICO_ACCESS_TOKEN` through the shell
environment, for example by reading it with hidden input. A verified running
deployment can supply its original token to the next release. The deployer
passes the token through the process environment and uses a temporary session
for verification.

To run without a Pico token on a non-loopback address, leave the shell token
unset and explicitly confirm the mode on each deployment:

```sh
npm run deploy -- --full --host 100.64.209.124 --port 4173 \
  --confirm-unauthenticated-non-loopback
```

The flag works with any local IPv4 or IPv6 bind address, including wildcards.
Any peer that can connect can read or change Pico data and submit work. The
Runtime records the choice in its startup arguments. A loopback deployment
without a token requires no flag.

## Updates and recovery

The deployer verifies the running unit against its last successful release
before it can stop it. A Runtime started outside the deployer must be stopped
through its own manager before deploying. The deployer asks the verified
Runtime to drain through an owner-only local control directory and times out if
the Runtime cannot acknowledge readiness. QQ ingress does not block
deployment. When replacing a legacy Runtime that has the old QQ drain blocker,
the deployer temporarily saves and disables QQ receive switches, then restores
them after the replacement passes health checks. The WebSocket reconnects when
the replacement Runtime starts. The deployer keeps the same state directory
and waits for the old process to exit before starting a replacement.

The release record advances after the deployer verifies the unit, listener,
WebUI and asset bytes, authentication mode, Runtime health, workspace and
plugin status. If replacing a running managed release fails, the deployer
tries to restore the previous artifacts and startup configuration. The data
directory requires a separate recovery procedure for any incompatible data
change. See [Executor release operations](EXECUTOR_RELEASE_OPERATIONS.md).

Releases and deployment records are stored under `data/deploy/`. The Executor
catalog remains at `dist/executor/releases/` so existing container mounts
continue to see releases. Keep the catalog directory in place. The unit is
transient and stays up after the deployment command exits. Run the deployment
command again after a reboot. Use
`journalctl --user -u pico-runtime-rewrite.service` for startup diagnostics.
If an interrupted deploy leaves `data/deploy/lock/`, confirm that its deployment
process has exited and inspect the live unit before removing that directory.
