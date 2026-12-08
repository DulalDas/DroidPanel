#!/bin/sh
# Stand-in for n8n / code-server: answers --version, otherwise records env and runs.
[ "$1" = "--version" ] && { echo "fake 1.0"; exit 0; }
echo "args:$* port:$N8N_PORT pw:$PASSWORD"
exec sleep 60
