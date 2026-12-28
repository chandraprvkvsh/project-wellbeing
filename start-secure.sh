#!/usr/bin/env bash
# Requires a user-selected model already pulled into this stack's Ollama volume.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
if [[ ! -c /dev/fuse ]]; then echo 'Secure mode requires Linux Docker Engine with /dev/fuse. See README.md.' >&2; exit 1; fi
files=(-f compose.secure.yml -f compose.secure.local.yml)
if [[ "${1:-}" == '--gpu' ]]; then files+=(-f compose.secure.gpu.yml); elif [[ -n "${1:-}" ]]; then echo 'Usage: ./start-secure.sh [--gpu]' >&2; exit 1; fi
docker compose "${files[@]}" config -q
docker compose "${files[@]}" build vault
docker compose "${files[@]}" up -d ingress vault ollama searxng
echo 'Secure stack started. Check the configured loopback port and create or unlock your vault.'
