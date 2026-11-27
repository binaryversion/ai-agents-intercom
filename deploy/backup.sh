#!/bin/sh
# Usage: backup.sh once | loop
# once: dump now. loop: dump daily at 02:00 (container time, UTC).
# Keeps the newest 14 .sql.gz files in $BACKUP_DIR.
set -eu
DIR="${BACKUP_DIR:-/backups}"
KEEP=14

backup_once() {
  mkdir -p "$DIR"
  out="$DIR/intercom-$(date -u +%Y%m%dT%H%M%SZ).sql.gz"
  if pg_dump | gzip > "$out.tmp"; then
    mv "$out.tmp" "$out"
    echo "backup written: $out"
  else
    rm -f "$out.tmp"
    echo "backup FAILED" >&2
    return 1
  fi
  ls -1t "$DIR"/*.sql.gz 2>/dev/null | tail -n +$((KEEP + 1)) | while read -r f; do rm -f "$f"; done
}

seconds_until_0200() {
  # container clock is UTC; 02:00 = 7200s into the day
  sod=$(( $(date +%s) % 86400 ))
  wait=$(( 7200 - sod ))
  [ "$wait" -le 0 ] && wait=$(( wait + 86400 ))
  echo "$wait"
}

case "${1:-}" in
  once) backup_once ;;
  loop)
    while true; do
      sleep "$(seconds_until_0200)"
      backup_once || true
    done ;;
  *) echo "usage: $0 once|loop" >&2; exit 2 ;;
esac
