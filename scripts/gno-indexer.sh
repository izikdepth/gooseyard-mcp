#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd)"
PARENT_DIR="$(cd -- "$REPO_ROOT/.." && pwd)"

resolve_bin() {
  if [ -n "${GNO_INDEXER_BIN:-}" ]; then
    printf '%s\n' "$GNO_INDEXER_BIN"
    return
  fi
  if command -v gooseyard >/dev/null 2>&1; then
    command -v gooseyard
    return
  fi
  local candidate
  for dir in "$REPO_ROOT" "$REPO_ROOT/bin" \
    "$PARENT_DIR/Indexer" "$PARENT_DIR/gooseyard-indexer" "$PARENT_DIR/gooseyard" "$PARENT_DIR/gno-indexer" \
    "$HOME/.local/bin" "$HOME/go/bin" "$HOME/bin" "/usr/local/bin"; do
    candidate="$dir/gooseyard"
    if [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return
    fi
  done
  printf 'gooseyard\n'
}

resolve_db() {
  local bin_path="$1"
  if [ -n "${GNO_INDEXER_DB:-}" ]; then
    printf '%s\n' "$GNO_INDEXER_DB"
    return
  fi
  local bin_dir=""
  if [[ "$bin_path" == */* ]]; then
    bin_dir="$(cd -- "$(dirname -- "$bin_path")" && pwd)"
  fi
  local xdg_data="${XDG_DATA_HOME:-$HOME/.local/share}"
  local candidate
  for candidate in \
    ${bin_dir:+"$bin_dir/data/gno-index.db"} \
    ${bin_dir:+"$bin_dir/gno-index.db"} \
    "$REPO_ROOT/data/gno-index.db" \
    "$PARENT_DIR/Indexer/data/gno-index.db" \
    "$PARENT_DIR/gooseyard-indexer/data/gno-index.db" \
    "$PARENT_DIR/gooseyard/data/gno-index.db" \
    "$PARENT_DIR/gno-indexer/data/gno-index.db" \
    "$xdg_data/gooseyard/gno-index.db" \
    "$HOME/.gooseyard/gno-index.db"; do
    if [ -n "$candidate" ] && [ -f "$candidate" ]; then
      printf '%s\n' "$candidate"
      return
    fi
  done
  printf './data/gno-index.db\n'
}

BIN="$(resolve_bin)"
DB="$(resolve_db "$BIN")"
EXPORT_DIR="${GNO_INDEXER_EXPORT_DIR:-$(dirname "$DB")/exports}"
ADDR="${GNO_INDEXER_ADDR:-127.0.0.1:1111}"
SCAN_INTERVAL="${GNO_INDEXER_SCAN_INTERVAL:-30m}"

cmd="${1:-stats}"
if [ "$#" -gt 0 ]; then
  shift
fi

case "$cmd" in
  paths)
    printf 'BIN=%s\nDB=%s\nEXPORT_DIR=%s\n' "$BIN" "$DB" "$EXPORT_DIR"
    ;;
  stats)
    exec "$BIN" stats --db "$DB" "$@"
    ;;
  serve)
    exec "$BIN" serve --addr "$ADDR" --scan-interval "$SCAN_INTERVAL" --db "$DB" "$@"
    ;;
  audit)
    exec "$BIN" audit --db "$DB" "$@"
    ;;
  testgen)
    exec "$BIN" testgen --db "$DB" "$@"
    ;;
  mcp)
    exec "$BIN" mcp --db "$DB" "$@"
    ;;
  crawl)
    exec "$BIN" crawl --source graphql --db "$DB" --export "$EXPORT_DIR" "$@"
    ;;
  *)
    exec "$BIN" "$cmd" --db "$DB" "$@"
    ;;
esac
