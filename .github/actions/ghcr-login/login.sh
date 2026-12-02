#!/usr/bin/env bash
#
# Log in to a registry, and try again when the answer timed out. One slow answer
# from the registry used to fail a publish whose code had nothing wrong, and the
# self-heal workflow does not retry a failed run.
set -euo pipefail

: "${GHCR_LOGIN_USERNAME:?GHCR_LOGIN_USERNAME must name the account to log in with}"
: "${GHCR_LOGIN_PASSWORD:?GHCR_LOGIN_PASSWORD must carry the password or token}"

GHCR_LOGIN_REGISTRY="${GHCR_LOGIN_REGISTRY:-ghcr.io}"
GHCR_LOGIN_TRIES="${GHCR_LOGIN_TRIES:-5}"
GHCR_LOGIN_DELAY="${GHCR_LOGIN_DELAY:-10}"

# Answers a registry gives when it is slow rather than refusing. A login whose
# output matches one of these is tried again; any other failure is final.
_transient() {   # <output>
  case "${1,,}" in
    *"deadline exceeded"*|*"timeout"*|*"timed out"*|*"tls handshake"*|*"connection reset"*|*"502"*|*"503"*|*"504"*)
      return 0
      ;;
  esac
  return 1
}

try=1
while [ "$try" -le "$GHCR_LOGIN_TRIES" ]; do
  if output="$(printf '%s' "$GHCR_LOGIN_PASSWORD" \
      | docker login "$GHCR_LOGIN_REGISTRY" \
          --username "$GHCR_LOGIN_USERNAME" --password-stdin 2>&1)"; then
    printf '%s\n' "$output"
    exit 0
  fi

  if ! _transient "$output"; then
    printf '%s\n' "$output" >&2
    exit 1
  fi

  printf '%s\n' "$output" >&2
  if [ "$try" -lt "$GHCR_LOGIN_TRIES" ]; then
    echo "the registry login to $GHCR_LOGIN_REGISTRY timed out on try $try of $GHCR_LOGIN_TRIES; trying again" >&2
    sleep "$((GHCR_LOGIN_DELAY * try))"
  fi
  try=$((try + 1))
done

echo "the registry login to $GHCR_LOGIN_REGISTRY failed after $GHCR_LOGIN_TRIES tries" >&2
exit 1
