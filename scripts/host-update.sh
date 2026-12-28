#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
ENV_FILE="${SPARKY_FITNESS_ENV_FILE:-$PROJECT_ROOT/.env}"
BACKUP_DIR="${SPARKY_FITNESS_BACKUP_DIR:-$PROJECT_ROOT/backup}"
BACKUP_KEEP_COUNT="${SPARKY_FITNESS_BACKUP_KEEP_COUNT:-14}"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "Environment file not found: $ENV_FILE" >&2
  exit 1
fi

compose=(
  docker compose
  --env-file "$ENV_FILE"
  -f "$PROJECT_ROOT/docker/docker-compose.prod.yml"
  -f "$PROJECT_ROOT/docker/docker-compose.fork.yml"
)

mkdir -p "$BACKUP_DIR"
if [[ "${SKIP_DATABASE_BACKUP:-0}" != "1" ]]; then
  if ! docker inspect -f '{{.State.Running}}' sparkyfitness-db 2>/dev/null |
    grep -qx true; then
    echo "sparkyfitness-db is not running; refusing to update without a backup." >&2
    echo "Set SKIP_DATABASE_BACKUP=1 only for a deliberate first deployment or restore workflow." >&2
    exit 1
  fi

  backup_path="$BACKUP_DIR/pre-upgrade-$(date -u +%Y%m%d-%H%M%S).dump"
  echo "Creating database backup: $backup_path"
  docker exec sparkyfitness-db sh -c \
    'export PGPASSWORD="$POSTGRES_PASSWORD"; pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' \
    > "$backup_path"
  test -s "$backup_path"

  if [[ "$BACKUP_KEEP_COUNT" =~ ^[1-9][0-9]*$ ]]; then
    mapfile -t old_backups < <(
      find "$BACKUP_DIR" -maxdepth 1 -type f \
        -name 'pre-upgrade-*.dump' -printf '%T@ %p\n' |
        sort -nr |
        tail -n "+$((BACKUP_KEEP_COUNT + 1))" |
        cut -d' ' -f2-
    )
    for old_backup in "${old_backups[@]}"; do
      rm -f -- "$old_backup"
    done
  fi
else
  echo "Skipping database backup as explicitly requested."
fi

echo "Pulling fork application images..."
"${compose[@]}" pull sparkyfitness-server sparkyfitness-frontend

echo "Recreating application services and waiting for health checks..."
"${compose[@]}" up -d --wait sparkyfitness-server sparkyfitness-frontend

echo "Fork update complete."
