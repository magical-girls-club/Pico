#!/bin/sh
set -eu

version=$(node --input-type=module -e 'import { readFileSync } from "node:fs"; process.stdout.write(JSON.parse(readFileSync("/opt/pico/artifacts/manifest.json", "utf8")).version)')
if [ -z "$version" ] || [ ! -d "/opt/pico/releases/$version" ]; then
  echo "executor.release_catalog_empty" >&2
  exit 1
fi
node /opt/pico/scripts/executor-release.mjs \
  --directory=/opt/pico/state \
  --catalog=/opt/pico/releases \
  install "container-bootstrap:$version" "$version"
exec node /opt/pico/state/current/main.mjs \
  --ledger=/opt/pico/state/executor.sqlite \
  --workspace-root=/workspace \
  --host=0.0.0.0 \
  --port=8787 \
  --log=/opt/pico/state/executor.log \
  --filesystem-mode=scoped
