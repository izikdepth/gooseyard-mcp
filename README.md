<div align="center">

# GOOSEYARD-MCP

**An MCP server powered by the `gooseyard` Gno.land Mainnet indexer and curated Cosmic Bull catalog, enabling AI agents to discover, inspect, audit, test, verify, and compose Gno smart contracts (`/p/` packages and `/r/` realms).**

</div>

---

## Install from GitHub Release

```bash
curl -fsSL https://raw.githubusercontent.com/izikdepth/gooseyard-mcp/Master/scripts/install.sh | bash
```

Or if you already downloaded a release archive or cloned the repo:

```bash
npm install
npm run setup
```

`scripts/setup.mjs` walks through network selection (`gnoland-1` / `onyx-1`), indexer URL/binary/DB discovery, and optionally writes or merges MCP server entries into `.mcp.json`, Claude Desktop, Antigravity, or Cursor.

## Build & Release on GitHub

```bash
# Build, run all tests, and create release/gooseyard-mcp-v<version>.tar.gz + .sha256
npm run release:pack
```

Pushing a tag like `v1.1.0` triggers [.github/workflows/release.yml](.github/workflows/release.yml) to run `npm test`, build the tarball + SHA-256 checksum, and attach them to the GitHub Release automatically.

## Setup & Usage (Development)

```bash
npm install
npm run build
npm test
```

### Environment Variables

| Variable | Description | Default |
| --- | --- | --- |
| `GNO_CHAIN_ID` | Default chain ID (`gnoland-1` or `onyx-1`) | `gnoland-1` |
| `GOOSEYARD_CATALOG_PATH` | Optional path override for `api/catalog.pack` (or `.json`) | Auto-detected |
| `GNO_INDEXER_URL` | `gooseyard serve` REST base URL (set `""` to disable) | `http://127.0.0.1:1111` |
| `GNO_INDEXER_BIN` | Optional override for `gooseyard` binary | Auto-discovered (`PATH`, sibling `Indexer/`, `~/.local/bin`) |
| `GNO_INDEXER_DB` | Optional override for `gno-index.db` SQLite index | Auto-discovered (relative to binary, sibling `Indexer/data/`, XDG data) |
| `GNO_INDEXER_TIMEOUT_MS` | HTTP/CLI timeout for indexer operations | `15000` |

### Claude Desktop / MCP Client Config

- Project-scoped clients (`.mcp.json`) work automatically via [`.mcp.json`](.mcp.json) (`node dist/src/index.js` + `bash scripts/gno-indexer.sh mcp`), which auto-discovers `gooseyard`, `gno-index.db`, and `api/catalog.pack`.
- For global clients like Claude Desktop or Antigravity, generate a config with your machine's resolved paths:

```bash
npm run mcp:config
# Or write directly to a target file:
# npm run mcp:config -- --write ~/.config/Claude/claude_desktop_config.json
```

See [claude_desktop_config.json](claude_desktop_config.json) for the template structure.

### Local Indexer Server & CLI Workflows

```bash
# Inspect SQLite index stats
npm run indexer:stats

# Start unified REST (/api/v1/*), Streamable HTTP MCP (/mcp), Web UI (/), and 30m scanner
npm run indexer:serve

# Run 8-rule Gno security audit or test generator against a local .gno directory or pkg
npm run indexer:audit -- --dir ./path/to/contract --format md
npm run indexer:testgen -- --dir ./path/to/contract --format unit
```

---

## Capabilities

### Discovery

- **`gno_chain_overview`** — Indexed Mainnet Gno overview (package, realm, function, deployer, and MsgCall counts plus top deployers) and curated catalog counts.
- **`gno_discover_contracts`** — Search `/p/` packages and `/r/` realms across the `gooseyard` Mainnet indexer merged with curated metadata (`purpose`, `signatures`, `dependencies`, cross-chain paths) from [api/catalog.pack](api/catalog.pack) (run `npm run catalog:unpack` to expand to raw JSON).
- **`cosmicbull_search_assets`** / **`cosmicbull_get_asset`** — Search and inspect the curated Cosmic Bull catalog with cross-chain compatibility checks.

### Developer Reuse & Composition

- **`gno_read_source`** — Read `.gno` source files and `gnomod.toml` from the Mainnet indexer (with vendored catalog fallback).
- **`gno_list_functions`** — List exported functions parsed from indexed `/r/` realm or `/p/` package sources, classifying:
  - `readOnlyFunctions` (pure / non-crossing)
  - `crossingFunctions` (leading `cur realm` — transaction-callable)
  - `capabilityHelpers` (secondary `realm` parameter — library pattern)
- **`gno_package_meta`** — Inspect indexed deployment metadata (deployer, block height, score, security model, version lineage).
- **`gno_resolve_dependencies`** — Recursively resolve `gno.land/...` and stdlib imports against the Mainnet indexer and vendored catalog.
- **`gno_integration_guide`** — Generate a reuse guide with categorized APIs, doc comments, `gnomod.toml`, dependencies, and Gno import/call snippets.
- **`gno_build_call_tx`** — Validate arguments against indexed/cataloged function signatures for a crossing entrypoint (`cur realm`) and generate an unsigned `/vm.m_call` payload, Adena wallet payload, and `gnokey maketx call` CLI command for user signing.

### Mainnet Indexer Audit, Testgen & Verification

- **`gno_indexer_stats`** — Indexed Mainnet taxonomy & counts (`/api/v1/stats` or CLI fallback).
- **`gno_indexer_search_packages`** / **`gno_indexer_package_context`** — Search indexed Mainnet packages by reliability score, domain, era, standard, and security model, and fetch anti-hallucination blueprints.
- **`gno_indexer_search_functions`** / **`gno_indexer_function_details`** — Search indexed functions by role, capability, and calling convention, and inspect full bodies, panic guards, caller snippets, and linked tests.
- **`gno_indexer_deployers`** — Inspect the Bayesian deployer leaderboard (`S`/`A`/`B`/`C`/`D`) or a specific deployer profile.
- **`gno_indexer_audit`** / **`gno_indexer_testgen`** / **`gno_indexer_verify`** — Run the 8-rule Gno security audit, generate `*_test.gno` / `*_filetest.gno` scaffolds, and verify draft `.gno` code against indexed symbols + `gno test`.

### MCP Resources & Prompts

- **Resources:** `gno://catalog/onyx-1`, `gno://catalog/gnoland-1`
- **Resource Template:** `gno://source/{network}/{pkgPath}`
- **Prompts:** `discover_and_reuse_contract`, `interact_with_realm`

---

<div align="center">
<sub>Under active development — open a PR or submit issues.</sub>
</div>
