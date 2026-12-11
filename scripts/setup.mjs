#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..');

function parseArgs(argv) {
  const opts = {
    yes: false,
    skipSmoke: false,
    link: false,
    includeIndexerMcp: true,
    targets: []
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--yes' || arg === '-y' || arg === '--non-interactive') opts.yes = true;
    else if (arg === '--skip-smoke') opts.skipSmoke = true;
    else if (arg === '--link') opts.link = true;
    else if (arg === '--no-indexer-mcp') opts.includeIndexerMcp = false;
    else if (arg === '--network' && argv[i + 1]) opts.network = argv[++i];
    else if (arg === '--indexer-url' && argv[i + 1]) opts.indexerUrl = argv[++i];
    else if (arg === '--indexer-bin' && argv[i + 1]) opts.indexerBin = argv[++i];
    else if (arg === '--indexer-db' && argv[i + 1]) opts.indexerDb = argv[++i];
    else if (arg === '--target' && argv[i + 1]) opts.targets.push(argv[++i]);
  }
  return opts;
}

function getClientConfigPaths() {
  const home = os.homedir();
  let claudePath = path.join(home, '.config', 'Claude', 'claude_desktop_config.json');
  if (process.platform === 'darwin') {
    claudePath = path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  } else if (process.platform === 'win32') {
    claudePath = path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json');
  }
  return {
    project: path.join(repoRoot, '.mcp.json'),
    claude: claudePath,
    antigravity: path.join(home, '.gemini', 'config', 'mcp_config.json'),
    cursor: path.join(home, '.cursor', 'mcp.json')
  };
}

function ensureBuiltAndDeps() {
  const sdkCheck = path.join(repoRoot, 'node_modules', '@modelcontextprotocol', 'sdk');
  if (!fs.existsSync(sdkCheck)) {
    console.log('Installing Node dependencies...');
    const hasLock = fs.existsSync(path.join(repoRoot, 'package-lock.json'));
    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    execFileSync(npmCmd, [hasLock ? 'ci' : 'install', '--omit=dev'], { cwd: repoRoot, stdio: 'inherit' });
  }
  const distEntry = path.join(repoRoot, 'dist', 'src', 'index.js');
  if (!fs.existsSync(distEntry)) {
    console.log('Building TypeScript sources...');
    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    execFileSync(npmCmd, ['run', 'build'], { cwd: repoRoot, stdio: 'inherit' });
  }
}

function mergeMcpConfig(targetPath, serversToAdd) {
  let existing = {};
  if (fs.existsSync(targetPath)) {
    const raw = fs.readFileSync(targetPath, 'utf8').trim();
    if (raw) {
      existing = JSON.parse(raw);
      fs.copyFileSync(targetPath, `${targetPath}.bak`);
    }
  }
  const prevServers = existing && typeof existing.mcpServers === 'object' && existing.mcpServers ? existing.mcpServers : {};
  const merged = {
    ...existing,
    mcpServers: {
      ...prevServers,
      ...serversToAdd
    }
  };
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
}

async function checkIndexerHealth(url) {
  if (!url) return false;
  try {
    const res = await fetch(`${url.replace(/\/+$/, '')}/api/v1/health`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  ensureBuiltAndDeps();

  const { getConfig } = await import('../dist/src/config.js');
  const detected = getConfig();
  const clientPaths = getClientConfigPaths();
  const interactive = !opts.yes && Boolean(process.stdin.isTTY);

  const rl = interactive ? readline.createInterface({ input: process.stdin, output: process.stdout }) : null;
  const ask = async (prompt, defaultValue) => {
    if (!rl) return defaultValue;
    const suffix = defaultValue !== '' ? ` [${defaultValue}]` : '';
    const answer = (await rl.question(`${prompt}${suffix}: `)).trim();
    return answer === '' ? defaultValue : answer;
  };

  try {
    console.log('\n=== Gooseyard Gno MCP Setup ===\n');
    console.log(`Install directory : ${repoRoot}`);
    console.log(`Detected binary   : ${detected.indexerBin}`);
    console.log(`Detected database : ${detected.indexerDb}\n`);

    // 1. Network
    let chainId = opts.network;
    if (!chainId) {
      const netChoice = await ask('Default Gno network? (1) gnoland-1 (Mainnet), (2) onyx-1 (Testnet)', '1');
      chainId = netChoice === '2' || netChoice.toLowerCase() === 'onyx-1' ? 'onyx-1' : 'gnoland-1';
    }

    // 2. Indexer REST URL
    let indexerUrl = opts.indexerUrl;
    if (indexerUrl === undefined) {
      const mode = await ask(
        'Indexer mode? (1) Local gooseyard serve [http://127.0.0.1:1111], (2) Custom URL, (3) Catalog-only (offline)',
        '1'
      );
      if (mode === '3' || mode.toLowerCase() === 'offline') {
        indexerUrl = '';
      } else if (mode === '2') {
        indexerUrl = await ask('Enter Indexer REST base URL', 'http://127.0.0.1:1111');
      } else {
        indexerUrl = 'http://127.0.0.1:1111';
      }
    }

    // 3. Binary & DB paths
    const indexerBin = opts.indexerBin ?? (await ask('Path or command for `gooseyard` indexer binary', detected.indexerBin));
    const indexerDb = opts.indexerDb ?? (await ask('Path to `gno-index.db` SQLite database', detected.indexerDb));

    // 4. Include standalone gooseyard-gno-indexer server
    let includeIndexerMcp = opts.includeIndexerMcp;
    if (interactive && opts.targets.length === 0) {
      const ans = await ask('Also configure `gooseyard-gno-indexer` MCP server alongside `gooseyard-gno`? (Y/n)', 'Y');
      includeIndexerMcp = !/^n(o)?$/i.test(ans);
    }

    // 5. Target config files
    let targets = opts.targets;
    if (targets.length === 0) {
      if (interactive) {
        console.log('\nSelect MCP client config(s) to update (comma-separated, e.g. 1,2):');
        console.log(`  1) Project .mcp.json (${clientPaths.project})`);
        console.log(`  2) Claude Desktop (${clientPaths.claude})`);
        console.log(`  3) Antigravity (${clientPaths.antigravity})`);
        console.log(`  4) Cursor (${clientPaths.cursor})`);
        console.log('  5) Custom file path');
        console.log('  6) Print JSON only (do not write files)');
        const rawSel = await ask('Selection', '6');
        for (const token of rawSel.split(',').map((s) => s.trim()).filter(Boolean)) {
          if (token === '1') targets.push(clientPaths.project);
          else if (token === '2') targets.push(clientPaths.claude);
          else if (token === '3') targets.push(clientPaths.antigravity);
          else if (token === '4') targets.push(clientPaths.cursor);
          else if (token === '5') {
            const custom = await ask('Custom JSON file path', '');
            if (custom) targets.push(path.resolve(custom));
          }
        }
      } else {
        targets = [];
      }
    } else {
      targets = targets.map((t) => clientPaths[t] ?? path.resolve(t));
    }

    // 6. Optional global npm link
    let doLink = opts.link;
    if (interactive && !opts.link) {
      const linkAns = await ask('Link `gooseyard-mcp` globally via `npm link`? (y/N)', 'N');
      doLink = /^y(es)?$/i.test(linkAns);
    }

    const entrypoint = path.join(repoRoot, 'dist', 'src', 'index.js');
    const mcpServers = {
      'gooseyard-gno': {
        command: 'node',
        args: [entrypoint],
        env: {
          GNO_CHAIN_ID: chainId,
          GNO_INDEXER_URL: indexerUrl,
          ...(indexerBin && indexerBin !== 'gooseyard' ? { GNO_INDEXER_BIN: indexerBin } : {}),
          ...(indexerDb && indexerDb !== './data/gno-index.db' ? { GNO_INDEXER_DB: indexerDb } : {})
        }
      }
    };

    if (includeIndexerMcp) {
      const dbExists = indexerDb && fs.existsSync(indexerDb);
      mcpServers['gooseyard-gno-indexer'] = {
        command: indexerBin || 'gooseyard',
        args: dbExists
          ? ['mcp', '--db', path.resolve(indexerDb)]
          : ['mcp', '--api', indexerUrl || 'http://127.0.0.1:1111']
      };
    }

    if (targets.length > 0) {
      for (const target of targets) {
        mergeMcpConfig(target, mcpServers);
        console.log(`Updated MCP config: ${target}`);
      }
    } else {
      console.log('\nGenerated MCP configuration:\n');
      console.log(JSON.stringify({ mcpServers }, null, 2));
    }

    if (doLink) {
      const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
      execFileSync(npmCmd, ['link'], { cwd: repoRoot, stdio: 'inherit' });
    }

    if (!opts.skipSmoke) {
      console.log('\nRunning MCP stdio smoke test...');
      execFileSync(process.execPath, [path.join(repoRoot, 'scripts', 'test-tools.mjs')], {
        cwd: repoRoot,
        env: { ...process.env, GNO_CHAIN_ID: chainId, GNO_INDEXER_URL: indexerUrl },
        stdio: 'inherit'
      });
    }

    if (indexerUrl) {
      const healthy = await checkIndexerHealth(indexerUrl);
      if (healthy) {
        console.log(`\nIndexer server reachable at ${indexerUrl}`);
      } else {
        console.log(`\nNote: Indexer server is not currently running at ${indexerUrl}.`);
        console.log('Start it with: npm run indexer:serve');
      }
    }
    console.log('\nSetup complete.');
  } finally {
    rl?.close();
  }
}

main().catch((err) => {
  console.error(`Setup failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
