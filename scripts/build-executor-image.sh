#!/bin/sh
set -eu

node scripts/build-executor-release.mjs
image=${1:-pico-executor:local}
podman build --file Dockerfile.executor --tag "$image" .
printf '%s\n' "$image"
