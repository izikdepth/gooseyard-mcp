import { getConfig } from '../config.js';
function decodeAbciData(value) {
    if (!value)
        return '';
    try {
        return Buffer.from(value, 'base64').toString('utf8');
    }
    catch (error) {
        throw new Error(`Failed to decode ABCI response base64 data: ${String(error)}`);
    }
}
function formatRpcError(err) {
    if (typeof err === 'string')
        return err;
    if (err && typeof err === 'object')
        return JSON.stringify(err);
    return String(err);
}
async function jsonRpcCall(method, params, optionsOrRpcUrl = getConfig().rpcUrl) {
    const opts = typeof optionsOrRpcUrl === 'string' ? { rpcUrl: optionsOrRpcUrl } : optionsOrRpcUrl;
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
            let parsed;
            try {
                parsed = JSON.parse(text);
            }
            catch {
                throw new Error(`RPC response was not valid JSON for ${method}: ${text.slice(0, 500)}`);
            }
            if (parsed.error) {
                throw new Error(`RPC error for ${method}: ${parsed.error.message ?? JSON.stringify(parsed.error)}`);
            }
            return parsed;
        }
        catch (error) {
            if (attempt >= maxAttempts) {
                throw error;
            }
            await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
        }
    }
    throw new Error(`JSON-RPC call failed for ${method}: no response`);
}
async function abciQuery(path, data, optionsOrRpcUrl = getConfig().rpcUrl) {
    const parsed = await jsonRpcCall('abci_query', {
        path,
        data: Buffer.from(data, 'utf8').toString('base64')
    }, optionsOrRpcUrl);
    const responseBase = parsed.result?.response?.ResponseBase ?? {};
    const errorMessage = responseBase.Error;
    if (errorMessage) {
        const formatted = formatRpcError(errorMessage);
        const log = responseBase.Log ? ` (${responseBase.Log})` : '';
        throw new Error(`ABCI query failed on ${path}: ${formatted}${log}`);
    }
    return decodeAbciData(responseBase.Data);
}
export async function rpcStatus(rpcOrOpts = getConfig().rpcUrl) {
    const opts = typeof rpcOrOpts === 'string' ? { rpcUrl: rpcOrOpts } : rpcOrOpts;
    const rpcUrl = opts.rpcUrl ?? getConfig().rpcUrl;
    const parsed = await jsonRpcCall('status', {}, opts);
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
export async function qrender(realmPath, renderPath = '', rpcOrOpts = getConfig().rpcUrl) {
    return abciQuery('vm/qrender', `${realmPath}:${renderPath}`, rpcOrOpts);
}
export async function qeval(realmPath, expression, rpcOrOpts = getConfig().rpcUrl) {
    const data = `${realmPath}.${expression}`;
    return abciQuery('vm/qeval', data, rpcOrOpts);
}
export async function qfuncs(realmPath, rpcOrOpts = getConfig().rpcUrl) {
    return abciQuery('vm/qfuncs', realmPath, rpcOrOpts);
}
export async function qfile(pkgPath, rpcOrOpts = getConfig().rpcUrl) {
    return abciQuery('vm/qfile', pkgPath, rpcOrOpts);
}
export async function qpkgmeta(pkgPath, rpcOrOpts = getConfig().rpcUrl) {
    return abciQuery('vm/qpkgmeta_json', pkgPath, rpcOrOpts);
}
export async function qpaths(prefix = 'gno.land/', rpcOrOpts = getConfig().rpcUrl) {
    const raw = await abciQuery('vm/qpaths', prefix, rpcOrOpts);
    return raw
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.startsWith('gno.land/') && line !== 'gno.land/');
}
