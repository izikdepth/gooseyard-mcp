<div align="center">

# GOOSEYARD-MCP

**An MCP server that enables AI agents to discover, inspect, compose/reuse, and interact with smart contracts (pure `/p/` packages and stateful `/r/` realms) deployed on `onyx-1` testnet and `gnoland-1` mainnet.**

</div>

---

## Setup & Usage

```bash
npm install
npm run build
npm test
```

### Environment Variables

| Variable | Description | Default |
| --- | --- | --- |
| `GNO_RPC_URL` | Default Gno RPC endpoint | `https://rpc.onyx.testnets.gno.land:443` |
| `GNO_CHAIN_ID` | Default chain ID (`onyx-1` or `gnoland-1`) | `onyx-1` |
| `GNO_RPC_TIMEOUT_MS` | RPC request timeout in milliseconds | `10000` |
| `GOOSEYARD_CATALOG_PATH` | Optional path override for `api/catalog_data.json` | Auto-detected |
| `GNO_ALLOWED_REALMS` | Optional comma-separated allowlist for `gno_render` / `gno_eval` | Unrestricted |
| `GNO_ALLOWED_FUNCS` | Optional comma-separated function allowlist for `gno_eval` | Unrestricted |
| `GNO_ENABLE_INVOICE_TOOLS` | Set to `true` to also expose legacy `invoices_*` tools | `false` |

### Claude Desktop / MCP Client Config

See [claude_desktop_config.json](claude_desktop_config.json).

---

## Capabilities

### Discovery

- **`gno_chain_overview`** — Live chain status (`chainId`, `latestHeight`) and counts/top namespaces of all deployed `/p/` packages and `/r/` realms via `vm/qpaths`.
- **`gno_discover_contracts`** — Search any deployed `/p/` package or `/r/` realm across the live chain (`vm/qpaths`), merged with curated metadata (`purpose`, `signatures`, `dependencies`, cross-chain paths) from [api/catalog_data.json](api/catalog_data.json).
- **`cosmicbull_search_assets`** / **`cosmicbull_get_asset`** — Search and inspect the curated Cosmic Bull catalog with cross-chain compatibility checks.

### Developer Reuse & Composition

- **`gno_read_source`** — Read `.gno` source files and `gnomod.toml` via `vm/qfile` (with vendored catalog fallback).
- **`gno_list_functions`** — List exported functions for both `/r/` realms (`vm/qfuncs`) and `/p/` packages (source parsing), classifying:
  - `readOnlyFunctions` (pure / `vm/qeval`-safe)
  - `crossingFunctions` (leading `cur realm` — transaction-callable)
  - `capabilityHelpers` (secondary `realm` parameter — library pattern)
- **`gno_package_meta`** — Inspect deployment status and creator via `vm/qpkgmeta_json`.
- **`gno_resolve_dependencies`** — Recursively resolve `gno.land/...` and stdlib imports and verify that every transitive dependency exists on the target network.
- **`gno_integration_guide`** — Generate a reuse guide with categorized APIs, doc comments, `gnomod.toml`, verified dependencies, known limitations, and Gno import/call snippets.

### Runtime Interaction (Read-Only + Unsigned Tx Builder)

- **`gno_render`** — Render any realm's `Render(path)` output via `vm/qrender` (delimited as untrusted on-chain text).
- **`gno_eval`** — Safely call any read-only function on any realm via `vm/qeval`, verified against live `vm/qfuncs` to block state-changing `realm` functions.
- **`gno_build_call_tx`** — Validate arguments against live `vm/qfuncs` for a crossing entrypoint (`cur realm`) and generate an unsigned `/vm.m_call` payload, Adena wallet payload, and `gnokey maketx call` CLI command for user signing.

### MCP Resources & Prompts

- **Resources:** `gno://catalog/onyx-1`, `gno://catalog/gnoland-1`
- **Resource Template:** `gno://source/{network}/{pkgPath}`
- **Prompts:** `discover_and_reuse_contract`, `interact_with_realm`

---

<div align="center">
<sub>Under active development — open a PR or submit issues.</sub>
</div>
