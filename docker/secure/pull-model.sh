#!/bin/sh
set -eu
case "${LOCAL_MODEL:?Set LOCAL_MODEL to an actual local model tag}" in *cloud*|*/*|*[!a-zA-Z0-9_.:-]*) echo 'Use a local Ollama model tag.' >&2; exit 1;; esac
ollama serve >/dev/null 2>&1 &
server_pid=$!
trap 'kill "$server_pid" 2>/dev/null || true' EXIT INT TERM
while ! ollama list >/dev/null 2>&1; do sleep 1; done
ollama pull "${LOCAL_MODEL:?Set LOCAL_MODEL to an actual local model tag}"
