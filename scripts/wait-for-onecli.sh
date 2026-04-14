#!/bin/bash
# Wait for OneCLI gateway to be healthy before starting NanoClaw.
# Used as ExecStartPre in the systemd service.

MAX_WAIT=120  # seconds
INTERVAL=2
ELAPSED=0
URL="http://127.0.0.1:10254"

while [ $ELAPSED -lt $MAX_WAIT ]; do
  if curl -sf -o /dev/null "$URL" 2>/dev/null; then
    echo "OneCLI gateway is ready (waited ${ELAPSED}s)"
    exit 0
  fi
  sleep $INTERVAL
  ELAPSED=$((ELAPSED + INTERVAL))
done

echo "WARNING: OneCLI gateway not ready after ${MAX_WAIT}s, starting anyway"
exit 0  # Don't block NanoClaw from starting
