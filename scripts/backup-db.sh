#!/usr/bin/env bash
# AlgoHub — safe online SQLite backup.
#
# Uses the SQLite .backup command (online, WAL-safe: it never reads a half-written
# page and does not block the server beyond a shared lock). Produces timestamped
# gzip archives under backups/ and prunes archives older than 14 days.
#
# Usage:
#   ./scripts/backup-db.sh                    # default DB data/algohub.db → backups/
#   ./scripts/backup-db.sh /path/to/data /path/to/backups
# Cron (02:30 IST daily):  30 2 * * * /opt/algohub/scripts/backup-db.sh
set -euo pipefail

DATA_DIR="${1:-$(cd "$(dirname "$0")/.." && pwd)/data}"
BACKUP_DIR="${2:-$(cd "$(dirname "$0")/.." && pwd)/backups}"
DB="$DATA_DIR/algohub.db"
RETENTION_DAYS=14

[ -f "$DB" ] || { echo "backup-db: no database at $DB" >&2; exit 1; }
mkdir -p "$BACKUP_DIR"

STAMP="$(date +%Y%m%d-%H%M%S)"
OUT="$BACKUP_DIR/algohub-$STAMP.db.gz"
TMP="$(mktemp "$BACKUP_DIR/.algohub-$STAMP.XXXXXX")"
trap 'rm -f "$TMP"' EXIT

# sqlite3 CLI preferred; python3 fallback (same online .backup semantics)
if command -v sqlite3 >/dev/null 2>&1; then
  sqlite3 "$DB" ".backup '$TMP'"
else
  python3 - "$DB" "$TMP" <<'PY'
import sqlite3, sys
src, dst = sys.argv[1], sys.argv[2]
with sqlite3.connect(src) as a, sqlite3.connect(dst) as b:
    a.backup(b)
PY
fi

gzip -9 "$TMP"; trap - EXIT     # move ownership of the temp file to the gzip output
[ -f "$TMP.gz" ] && mv "$TMP.gz" "$OUT"

# WAL/SHM never copied — .backup includes committed WAL content already
find "$BACKUP_DIR" -name 'algohub-*.db.gz' -type f -mtime +"$RETENTION_DAYS" -delete

echo "backup-db: $OUT ($(du -h "$OUT" | cut -f1)) · retention ${RETENTION_DAYS}d · $(ls "$BACKUP_DIR"/algohub-*.db.gz 2>/dev/null | wc -l) archive(s)"
