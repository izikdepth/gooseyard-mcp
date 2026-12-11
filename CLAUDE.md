# Claude Instructions (`Gooseyard-Mcp`)

This repository provides the `gooseyard-gno` TypeScript MCP server (`src/`) and integrates the `gooseyard` Gno.land Mainnet indexer & MCP server (`GNO_INDEXER_BIN` / `GNO_INDEXER_URL`).

- Build & test: `npm run build`, `npm test`
- Local indexer CLI wrapper: `bash scripts/gno-indexer.sh <stats|serve|audit|testgen|mcp|crawl>`

## Gno.land Indexer MCP Rules (`gooseyard-gno-indexer`)

Before writing, testing, or auditing `.gno` contracts, always ground your work in `gooseyard-gno-indexer`:

1. **Discover patterns & trusted authors first:** call `list_gno_taxonomy`, `search_gno_packages` (prefer `era: "modern_interrealm"` and higher `min_score`), and `list_top_deployers` / `get_deployer_profile`.
2. **Never guess imports or signatures:** call `get_contract_context` (`pkg_path`, `include_files: true`) on every `gno.land/...` dependency and `search_gno_functions` / `get_function_details` (`pkg_path#Symbol`) for real calling conventions (`cur realm`, `cross`), panic guards, and Mainnet caller/test snippets.
3. **Writing code loop:** `search_gno_packages` -> `get_contract_context` -> write `.gno` -> `audit_gno_contract` -> `generate_gno_tests` -> `verify_gno_code` (`run_gno_test: true`).
4. **Writing tests loop:** `get_contract_context` (`include_files: true`) -> `generate_gno_tests` (pass `pkg_path` or `files`) -> refine assertions using `get_function_details` panic strings & `reference_tests` -> `verify_gno_code`.
5. **Security audit loop:** `audit_gno_contract` (pass `pkg_path` or `files`) -> inspect every `HIGH`/`MEDIUM` finding, attack surface row, and Gno checklist -> cross-check full sources via `get_contract_context` (`include_files: true`) and external callers via `get_function_details` -> generate PoC tests with `generate_gno_tests`.
