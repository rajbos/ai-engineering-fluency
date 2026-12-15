#!/usr/bin/env bash
# Start the Ollama version pinned in .github/tooling/ollama/Dockerfile and wait
# until its API answers on localhost:11434.
set -euo pipefail

dockerfile="$(dirname "${BASH_SOURCE[0]}")/../tooling/ollama/Dockerfile"
image="$(sed -n 's/^FROM //p' "$dockerfile")"
if [[ ! "$image" =~ ^ollama/ollama:[^[:space:]]+@sha256:[0-9a-f]{64}$ ]]; then
  echo "::error::Expected one digest-pinned ollama/ollama image in $dockerfile, got: $image"
  exit 1
fi

echo "Starting $image"
docker run --detach --name ollama --publish 127.0.0.1:11434:11434 "$image"

for _ in {1..60}; do
  if curl -fsS http://localhost:11434/api/version; then
    echo
    exit 0
  fi
  sleep 2
done
docker logs ollama
echo "::error::Ollama did not become ready"
exit 1
