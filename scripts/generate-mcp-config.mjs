import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { getConfig } from '../dist/src/config.js';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..');
const entrypoint = path.join(repoRoot, 'dist', 'src', 'index.js');
const cfg = getConfig();

const payload = {
  mcpServers: {
    'gooseyard-gno': {
      command: 'node',
      args: [entrypoint],
      env: {
        GNO_CHAIN_ID: cfg.chainId,
        GNO_INDEXER_URL: cfg.indexerUrl || 'http://127.0.0.1:1111',
        GNO_INDEXER_BIN: cfg.indexerBin,
        GNO_INDEXER_DB: cfg.indexerDb
      }
    },
    'gooseyard-gno-indexer': {
      command: cfg.indexerBin,
      args: ['mcp', '--db', cfg.indexerDb]
    }
  }
};

const json = `${JSON.stringify(payload, null, 2)}\n`;
const writeIdx = process.argv.indexOf('--write');
if (writeIdx !== -1) {
  const outPath = process.argv[writeIdx + 1];
  if (!outPath) {
    console.error('Missing target path after --write');
    process.exit(2);
  }
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(path.resolve(outPath), json, 'utf8');
  console.error(`Wrote MCP config to ${path.resolve(outPath)}`);
} else {
  process.stdout.write(json);
}
