#!/usr/bin/env bash
set -euo pipefail

REPO="${GOOSEYARD_GITHUB_REPO:-izikdepth/gooseyard-mcp}"
BRANCH="${GOOSEYARD_GITHUB_BRANCH:-Master}"
VERSION="${GOOSEYARD_VERSION:-latest}"
INSTALL_DIR="${GOOSEYARD_INSTALL_DIR:-$HOME/.local/share/gooseyard-mcp}"
LOCAL_MODE=0
NON_INTERACTIVE=0
SETUP_ARGS=()

usage() {
  cat <<'EOF'
Gooseyard Gno MCP Installer

Usage:
  install.sh [options] [-- <setup.mjs options>]

Options:
  --repo OWNER/REPO    GitHub repository (default: izikdepth/gooseyard-mcp)
  --version TAG        Release tag to install, e.g. v1.1.0 (default: latest)
  --dir PATH           Install directory (default: ~/.local/share/gooseyard-mcp)
  --local              Skip GitHub download and run setup in current repo
  -y, --yes            Run setup non-interactively with defaults
  -h, --help           Show this help
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --repo)
      REPO="$2"
      shift 2
      ;;
    --version)
      VERSION="$2"
      shift 2
      ;;
    --dir)
      INSTALL_DIR="$2"
      shift 2
      ;;
    --local)
      LOCAL_MODE=1
      shift
      ;;
    -y|--yes|--non-interactive)
      NON_INTERACTIVE=1
      SETUP_ARGS+=("--yes")
      shift
      ;;
    --)
      shift
      SETUP_ARGS+=("$@")
      break
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      SETUP_ARGS+=("$1")
      shift
      ;;
  esac
done

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Error: required command '$1' not found." >&2
    exit 1
  fi
}

require_cmd node
require_cmd npm

NODE_MAJOR="$(node -p "Number(process.versions.node.split('.')[0])")"
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "Error: Node.js >= 20 is required (found $(node -v))." >&2
  exit 1
fi

if [ "$LOCAL_MODE" -eq 1 ]; then
  SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
  TARGET_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd)"
else
  require_cmd curl
  require_cmd tar

  TMP_DIR="$(mktemp -d)"
  trap 'rm -rf "$TMP_DIR"' EXIT

  API_URL="https://api.github.com/repos/$REPO/releases"
  if [ "$VERSION" = "latest" ]; then
    RELEASE_URL="$API_URL/latest"
  else
    RELEASE_URL="$API_URL/tags/$VERSION"
  fi

  echo "Checking GitHub release for $REPO ($VERSION)..."
  RELEASE_JSON=""
  if RELEASE_JSON="$(curl -fsSL -H "Accept: application/vnd.github+json" "$RELEASE_URL" 2>/dev/null)"; then
    :
  else
    RELEASE_JSON=""
  fi

  ASSET_URL=""
  SHA_URL=""
  if [ -n "$RELEASE_JSON" ]; then
    read -r ASSET_URL SHA_URL < <(
      RELEASE_JSON="$RELEASE_JSON" node -e '
        const data = JSON.parse(process.env.RELEASE_JSON || "{}");
        const assets = Array.isArray(data.assets) ? data.assets : [];
        const tgz = assets.find((a) => /^gooseyard-mcp-.*\.tar\.gz$/.test(a.name));
        const sha = tgz ? assets.find((a) => a.name === `${tgz.name}.sha256`) : null;
        console.log(`${tgz?.browser_download_url || ""} ${sha?.browser_download_url || ""}`);
      '
    )
  fi

  ARCHIVE="$TMP_DIR/gooseyard-mcp.tar.gz"
  EXTRACT_DIR="$TMP_DIR/extracted"
  mkdir -p "$EXTRACT_DIR"

  if [ -n "$ASSET_URL" ]; then
    echo "Downloading release asset: $ASSET_URL"
    curl -fsSL "$ASSET_URL" -o "$ARCHIVE"
    if [ -n "$SHA_URL" ]; then
      curl -fsSL "$SHA_URL" -o "$ARCHIVE.sha256"
      EXPECTED_HASH="$(awk '{print $1}' "$ARCHIVE.sha256")"
      ACTUAL_HASH="$(node -e '
        const fs = require("fs");
        const crypto = require("crypto");
        console.log(crypto.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"));
      ' "$ARCHIVE")"
      if [ "$EXPECTED_HASH" != "$ACTUAL_HASH" ]; then
        echo "Error: SHA-256 checksum mismatch! Expected $EXPECTED_HASH, got $ACTUAL_HASH" >&2
        exit 1
      fi
      echo "Verified SHA-256 checksum."
    fi
  else
    if [ "$VERSION" = "latest" ]; then
      FALLBACK_URL="https://github.com/$REPO/archive/refs/heads/$BRANCH.tar.gz"
    else
      FALLBACK_URL="https://github.com/$REPO/archive/refs/tags/$VERSION.tar.gz"
    fi
    echo "No prebuilt release asset found; downloading source archive: $FALLBACK_URL"
    curl -fsSL "$FALLBACK_URL" -o "$ARCHIVE"
  fi

  tar -xzf "$ARCHIVE" -C "$EXTRACT_DIR"
  EXTRACTED_ROOT="$(find "$EXTRACT_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
  if [ -z "$EXTRACTED_ROOT" ]; then
    echo "Error: failed to extract release archive." >&2
    exit 1
  fi

  mkdir -p "$(dirname "$INSTALL_DIR")"
  rm -rf "$INSTALL_DIR"
  mv "$EXTRACTED_ROOT" "$INSTALL_DIR"
  TARGET_DIR="$INSTALL_DIR"
  echo "Installed files to: $TARGET_DIR"
fi

cd "$TARGET_DIR"

if [ ! -d "$TARGET_DIR/node_modules/@modelcontextprotocol/sdk" ]; then
  echo "Installing dependencies..."
  if [ -f "$TARGET_DIR/package-lock.json" ]; then
    if [ ! -f "$TARGET_DIR/dist/src/index.js" ]; then
      npm ci
    else
      npm ci --omit=dev
    fi
  else
    npm install
  fi
fi

if [ ! -f "$TARGET_DIR/dist/src/index.js" ]; then
  echo "Building TypeScript sources..."
  npm run build
fi

if [ "$NON_INTERACTIVE" -eq 0 ] && [ ! -t 0 ] && [ -r /dev/tty ]; then
  exec node "$TARGET_DIR/scripts/setup.mjs" "${SETUP_ARGS[@]}" </dev/tty
else
  exec node "$TARGET_DIR/scripts/setup.mjs" "${SETUP_ARGS[@]}"
fi
