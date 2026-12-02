#!/usr/bin/env bash
# Nächtliches Backup des Homeserver-Stacks auf eine zweite Platte.
#
#   sudo ./scripts/backup.sh /mnt/backup
#
# Gesichert werden: Musik, YouTube-Audio, Jellyfin-Einstellungen (Playlists, Favoriten,
# Gehört-Status), Tonspur-Daten, Deemix-/Pinchflat-Einstellungen und die .env.
# Gelöschte oder überschriebene Dateien landen 30 Tage lang unter <Ziel>/tonspur/geloescht/<Datum>,
# damit ein versehentliches Löschen nicht nachts mitgesichert wird.
set -euo pipefail

DEST="${1:-/mnt/backup}"
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
COMPOSE="docker compose -f homeserver.compose.yml"

# Nur sichern, wenn die Backup-Platte wirklich eingebunden ist – sonst schriebe rsync auf die interne SSD
mountpoint -q "$DEST" || { echo "$(date '+%F %T') Backup-Ziel $DEST ist nicht eingebunden – Abbruch"; exit 1; }

env_value() { grep -E "^$1=" .env 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '"' || true; }
MUSIC="$(env_value MUSIC_HOST_DIR)"; MUSIC="${MUSIC:-$ROOT/music}"
YOUTUBE="$(env_value YOUTUBE_HOST_DIR)"; YOUTUBE="${YOUTUBE:-$ROOT/youtube}"

TODAY="$(date +%F)"
OUT="$DEST/tonspur"
TRASH="$OUT/geloescht/$TODAY"
mkdir -p "$OUT"
sync_dir() { # Quelle Ziel [weitere rsync-Optionen]
  local src="$1" dst="$2"; shift 2
  [ -d "$src" ] || return 0
  rsync -a --delete --backup --backup-dir="$TRASH/$(basename "$dst")" "$@" "$src/" "$OUT/$dst/"
}

echo "$(date '+%F %T') Backup startet nach $OUT"
sync_dir "$MUSIC" musik
sync_dir "$YOUTUBE" youtube
sync_dir "$ROOT/data" tonspur-data --exclude cache/

# Jellyfin kurz anhalten, damit die Datenbank (Playlists!) in einem sauberen Zustand kopiert wird
$COMPOSE stop jellyfin >/dev/null
trap '$COMPOSE start jellyfin >/dev/null' EXIT
sync_dir "$ROOT/jellyfin/config" jellyfin-config --exclude cache/ --exclude transcodes/
$COMPOSE start jellyfin >/dev/null
trap - EXIT

sync_dir "$ROOT/deemix/config" deemix-config
sync_dir "$ROOT/pinchflat/config" pinchflat-config
install -m 600 .env "$OUT/env-backup"

# Papierkorb nach 30 Tagen leeren
find "$OUT/geloescht" -mindepth 1 -maxdepth 1 -type d -mtime +30 -exec rm -rf {} + 2>/dev/null || true

date '+%F %T' > "$OUT/LETZTES-BACKUP.txt"
echo "$(date '+%F %T') Backup fertig ($(du -sh "$OUT" | cut -f1) auf der Backup-Platte)"
