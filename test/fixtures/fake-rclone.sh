#!/bin/sh
# Test double for rclone: remotes map to a local folder named by FAKE_RCLONE_ROOT.
root="$FAKE_RCLONE_ROOT"
map() { case "$1" in *:*) echo "$root/${1#*:}" ;; *) echo "$1" ;; esac; }
case "$1" in
  copyto) src=$(map "$2"); dst=$(map "$3"); mkdir -p "$(dirname "$dst")"; cp "$src" "$dst" ;;
  lsjson) d=$(map "$2"); [ -d "$d" ] || { echo "directory not found" >&2; exit 3; }
          printf '['; first=1; for f in "$d"/*; do [ -f "$f" ] || continue; [ $first = 1 ] || printf ','; first=0
          printf '{"Name":"%s","Size":%s,"ModTime":"2026-01-01T00:00:00Z"}' "$(basename "$f")" "$(wc -c < "$f")"; done; printf ']\n' ;;
  *) echo "unsupported" >&2; exit 1 ;;
esac
