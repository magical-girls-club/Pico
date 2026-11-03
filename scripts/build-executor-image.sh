#!/bin/sh
set -eu

node scripts/build-executor-release.mjs
image=${1:-pico-executor:local}
pico_data_directory=${PICO_DATA_DIRECTORY:-data/runtime}
pico_podman_root=${PICO_PODMAN_ROOT:-"$pico_data_directory/podman"}
podman --root "$pico_podman_root" build --file Dockerfile.executor --tag "$image" .
printf '%s\n' "$image"
