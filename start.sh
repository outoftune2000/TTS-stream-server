#!/usr/bin/env bash
set -a
source .env
set +a

# LD_LIBRARY_PATH must be set before the process starts for dlopen to see it
if [ -n "$KOKORO_GPU" ] && [ "${KOKORO_GPU,,}" != "false" ]; then
  compat="/tmp/cuda12-compat"
  if [ -d "$compat" ]; then
    export LD_LIBRARY_PATH="$compat${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
  fi
fi

exec node server.mjs "$@"
