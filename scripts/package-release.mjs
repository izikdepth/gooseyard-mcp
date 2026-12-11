import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
const version = process.env.RELEASE_VERSION?.replace(/^v/, '') || pkg.version;

const releaseDir = path.join(repoRoot, 'release');
const stageName = `gooseyard-mcp-v${version}`;
const stageDir = path.join(releaseDir, stageName);
const archivePath = path.join(releaseDir, `${stageName}.tar.gz`);
const shaPath = `${archivePath}.sha256`;

const includeItems = [
  'dist',
  'api',
  'scripts',
  'package.json',
  'package-lock.json',
  'README.md',
  'AGENTS.md',
  'CLAUDE.md',
  '.mcp.json',
  'claude_desktop_config.json'
];

fs.rmSync(stageDir, { recursive: true, force: true });
fs.mkdirSync(stageDir, { recursive: true });

for (const item of includeItems) {
  const src = path.join(repoRoot, item);
  if (!fs.existsSync(src)) {
    throw new Error(`Required release item missing: ${item}`);
  }
  fs.cpSync(src, path.join(stageDir, item), { recursive: true });
}

// Ensure entrypoint and shell scripts preserve executable permissions
fs.chmodSync(path.join(stageDir, 'dist', 'src', 'index.js'), 0o755);
fs.chmodSync(path.join(stageDir, 'scripts', 'gno-indexer.sh'), 0o755);
fs.chmodSync(path.join(stageDir, 'scripts', 'install.sh'), 0o755);

if (fs.existsSync(archivePath)) fs.unlinkSync(archivePath);
execFileSync('tar', ['-czf', archivePath, '-C', releaseDir, stageName], { stdio: 'inherit' });

const hash = crypto.createHash('sha256').update(fs.readFileSync(archivePath)).digest('hex');
fs.writeFileSync(shaPath, `${hash}  ${path.basename(archivePath)}\n`, 'utf8');
fs.rmSync(stageDir, { recursive: true, force: true });

console.log(`Created release archive: ${archivePath}`);
console.log(`SHA-256 (${path.basename(shaPath)}): ${hash}`);
