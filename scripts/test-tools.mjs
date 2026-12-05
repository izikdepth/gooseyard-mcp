import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const rootDir = join(scriptDir, '..');
const entrypoint = join(rootDir, 'dist', 'src', 'index.js');

const server = spawn('node', [entrypoint], {
  cwd: rootDir,
  env: process.env,
  stdio: ['pipe', 'pipe', 'inherit']
});

let buffer = '';
let requestId = 1;

function send(method, params = {}) {
  server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: requestId++, method, params })}\n`);
}

server.stdout.setEncoding('utf8');
server.stdout.on('data', (chunk) => {
  buffer += chunk;
  const lines = buffer.split('\n');
  buffer = lines.pop() ?? '';
  for (const line of lines) {
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (message.id === 1) send('tools/list', {});
    if (message.id === 2) {
      const tools = message.result?.tools;
      if (!Array.isArray(tools) || tools.length < 10) {
        throw new Error(`Expected >= 10 MCP tools, got ${tools?.length}`);
      }
      console.log(`MCP tools/list returned ${tools.length} tools: ${tools.map((t) => t.name).join(', ')}`);
      send('resources/list', {});
    }
    if (message.id === 3) {
      const resources = message.result?.resources;
      if (!Array.isArray(resources) || resources.length < 2) {
        throw new Error('MCP resources/list returned insufficient resources');
      }
      console.log(`MCP resources/list returned ${resources.length} resources`);
      send('resources/templates/list', {});
    }
    if (message.id === 4) {
      const templates = message.result?.resourceTemplates;
      if (!Array.isArray(templates) || templates.length === 0) {
        throw new Error('MCP resources/templates/list returned no templates');
      }
      console.log(`MCP resources/templates/list returned ${templates.length} templates`);
      send('prompts/list', {});
    }
    if (message.id === 5) {
      const prompts = message.result?.prompts;
      if (!Array.isArray(prompts) || prompts.length < 2) {
        throw new Error('MCP prompts/list returned insufficient prompts');
      }
      console.log(`MCP prompts/list returned ${prompts.length} prompts`);
      send('tools/call', {
        name: 'cosmicbull_search_assets',
        arguments: { query: 'coinio', network: 'gnoland-1' }
      });
    }
    if (message.id === 6) {
      if (message.result?.isError) {
        throw new Error(`tools/call failed: ${JSON.stringify(message.result)}`);
      }
      console.log('MCP tools/call cosmicbull_search_assets succeeded');
      server.stdin.end();
    }
  }
});

server.on('exit', (code) => {
  if (code !== null && code !== 0) process.exit(code);
});

send('initialize', {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: { name: 'gooseyard-test', version: '1.1.0' }
});
