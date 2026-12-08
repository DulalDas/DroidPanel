#!/bin/sh
echo "2026 INF Requesting new quick Tunnel"
echo "2026 INF |  https://fake-demo-words.trycloudflare.com  |"
if [ -n "$TUNNEL_TOKEN" ]; then echo "token-seen:${#TUNNEL_TOKEN}"; fi
exec sleep 60
