import { getConfig } from '../config.js';

type AbciResponse = {
  result?: {
    response?: {
      ResponseBase?: {
        Error?: string | Record<string, unknown> | null;
        Log?: string | null;
        Data?: string | null;
      };
    };
  };
  error?: { message?: string; code?: number; data?: unknown };
};

type StatusResponse = {
  result?: {
    node_info?: {
      network?: string;
      moniker?: string;
      version?: string;
    };
    sync_info?: {
      latest_block_height?: string;
      latest_block_time?: string;
      catching_up?: boolean;
    };
  };
  error?: { message?: string };
};

export interface ChainStatus {
  rpcUrl: string;
  chainId: string;
  latestHeight: number;
  latestTime: string;
  catchingUp: boolean;
  moniker: string;
}

export interface AbciOptions {
  rpcUrl?: string;
  timeoutMs?: number;
  attempts?: number;
}

function decodeAbciData(value: string | null | undefined): string {
  if (!value) return '';
  try {
    return Buffer.from(value, 'base64').toString('utf8');
  } catch (error) {
    throw new Error(`Failed to decode ABCI response base64 data: ${String(error)}`);
  }
}

function formatRpcError(err: unknown): string {
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object') return JSON.stringify(err);
  return String(err);
}

async function jsonRpcCall<T>(
  method: string,
  params: Record<string, unknown>,
  optionsOrRpcUrl: string | AbciOptions = getConfig().rpcUrl
): Promise<T> {
  const opts: AbciOptions = typeof optionsOrRpcUrl === 'string' ? { rpcUrl: optionsOrRpcUrl } : optionsOrRpcUrl;
  const rpcUrl = opts.rpcUrl ?? getConfig().rpcUrl;
  const requestBody = JSON.stringify({
    jsonrpc: '2.0',
    id: '1',
    method,
    params
  });

  const timeoutMs = opts.timeoutMs ?? Number(getConfig().rpcTimeoutMs ?? process.env.GNO_RPC_TIMEOUT_MS ?? '10000');
  const maxAttempts = Math.max(1, opts.attempts ?? 3);

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetch(rpcUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': 'gooseyard-mcp/1.1.0'
        },
        body: requestBody,
        signal: AbortSignal.timeout(timeoutMs)
      });

      const text = await response.text();
      let parsed: T & { error?: { message?: string } };
      try {
        parsed = JSON.parse(text) as T & { error?: { message?: string } };
      } catch {
        throw new Error(`RPC response was not valid JSON for ${method}: ${text.slice(0, 500)}`);
      }

      if (parsed.error) {
        throw new Error(`RPC error for ${method}: ${parsed.error.message ?? JSON.stringify(parsed.error)}`);
      }

      return parsed;
    } catch (error) {
      if (attempt >= maxAttempts) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
    }
  }

  throw new Error(`JSON-RPC call failed for ${method}: no response`);
}

async function abciQuery(path: string, data: string, optionsOrRpcUrl: string | AbciOptions = getConfig().rpcUrl): Promise<string> {
  const parsed = await jsonRpcCall<AbciResponse>(
    'abci_query',
    {
      path,
      data: Buffer.from(data, 'utf8').toString('base64')
    },
    optionsOrRpcUrl
  );

  const responseBase = parsed.result?.response?.ResponseBase ?? {};
  const errorMessage = responseBase.Error;
  if (errorMessage) {
    const formatted = formatRpcError(errorMessage);
    const log = responseBase.Log ? ` (${responseBase.Log})` : '';
    throw new Error(`ABCI query failed on ${path}: ${formatted}${log}`);
  }

  return decodeAbciData(responseBase.Data);
}

export async function rpcStatus(rpcOrOpts: string | AbciOptions = getConfig().rpcUrl): Promise<ChainStatus> {
  const opts: AbciOptions = typeof rpcOrOpts === 'string' ? { rpcUrl: rpcOrOpts } : rpcOrOpts;
  const rpcUrl = opts.rpcUrl ?? getConfig().rpcUrl;
  const parsed = await jsonRpcCall<StatusResponse>('status', {}, opts);
  const nodeInfo = parsed.result?.node_info ?? {};
  const syncInfo = parsed.result?.sync_info ?? {};
  return {
    rpcUrl,
    chainId: nodeInfo.network ?? '',
    latestHeight: Number(syncInfo.latest_block_height ?? 0),
    latestTime: syncInfo.latest_block_time ?? '',
    catchingUp: Boolean(syncInfo.catching_up),
    moniker: nodeInfo.moniker ?? ''
  };
}

export async function qrender(realmPath: string, renderPath = '', rpcOrOpts: string | AbciOptions = getConfig().rpcUrl): Promise<string> {
  return abciQuery('vm/qrender', `${realmPath}:${renderPath}`, rpcOrOpts);
}

export async function qeval(realmPath: string, expression: string, rpcOrOpts: string | AbciOptions = getConfig().rpcUrl): Promise<string> {
  const data = `${realmPath}.${expression}`;
  return abciQuery('vm/qeval', data, rpcOrOpts);
}

export async function qfuncs(realmPath: string, rpcOrOpts: string | AbciOptions = getConfig().rpcUrl): Promise<string> {
  return abciQuery('vm/qfuncs', realmPath, rpcOrOpts);
}

export async function qfile(pkgPath: string, rpcOrOpts: string | AbciOptions = getConfig().rpcUrl): Promise<string> {
  return abciQuery('vm/qfile', pkgPath, rpcOrOpts);
}

export async function qpkgmeta(pkgPath: string, rpcOrOpts: string | AbciOptions = getConfig().rpcUrl): Promise<string> {
  return abciQuery('vm/qpkgmeta_json', pkgPath, rpcOrOpts);
}

export async function qpaths(prefix = 'gno.land/', rpcOrOpts: string | AbciOptions = getConfig().rpcUrl): Promise<string[]> {
  const raw = await abciQuery('vm/qpaths', prefix, rpcOrOpts);
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('gno.land/') && line !== 'gno.land/');
}
