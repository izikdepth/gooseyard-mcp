import { z } from 'zod';
import { ensureRealmAllowed, getConfig, guardAllowlistAgainstCurRealm, parseGnoFunctionSignatures, validateAddress, validateEvalExpression } from '../config.js';
import { parseGnoScalar } from '../gno/parser.js';
import { qeval, qfuncs, qrender } from '../gno/rpc.js';
import { buildReadExpression, toUntrustedText } from '../gno/reuse.js';
const addressSchema = z.string().trim().min(1).regex(/^g1[a-z0-9]{38}$/, {
    message: 'Address must match ^g1[a-z0-9]{38}$'
});
const nonNegativeIntSchema = z.number().int().nonnegative();
const maybeStringSchema = z.string().trim().default('');
const realmSchema = z.object({ realm: z.string().trim().min(1) });
const renderSchema = z.object({ realm: z.string().trim().min(1), path: maybeStringSchema });
const invoiceIdSchema = z.object({ realm: z.string().trim().min(1), issuer: addressSchema, id: nonNegativeIntSchema });
const issuerSchema = z.object({ realm: z.string().trim().min(1), issuer: addressSchema });
function splitTopLevel(value, separator) {
    const result = [];
    let current = '';
    let quote = null;
    let depth = 0;
    for (let i = 0; i < value.length; i += 1) {
        const ch = value[i];
        if (quote) {
            current += ch;
            if (ch === quote && value[i - 1] !== '\\')
                quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            current += ch;
            continue;
        }
        if (ch === '(')
            depth += 1;
        if (ch === ')')
            depth = Math.max(0, depth - 1);
        if (ch === separator && depth === 0) {
            result.push(current.trim());
            current = '';
            continue;
        }
        current += ch;
    }
    if (current.trim() !== '')
        result.push(current.trim());
    return result;
}
function parseInvoiceInfo(raw) {
    const trimmed = raw.trim();
    if (!trimmed)
        throw new Error('Empty InvoiceInfo response');
    const inner = trimmed.slice(1, -1).trim();
    const parts = splitTopLevel(inner, ',');
    if (parts.length !== 6) {
        return { payer: '', amount: 0, paid: 0, dueHeight: 0, issuedAt: 0, status: '', raw: trimmed };
    }
    const [payer, amount, paid, dueHeight, issuedAt, status] = parts;
    return {
        payer: String(parseGnoScalar(payer) ?? ''),
        amount: Number(parseGnoScalar(amount) ?? 0),
        paid: Number(parseGnoScalar(paid) ?? 0),
        dueHeight: Number(parseGnoScalar(dueHeight) ?? 0),
        issuedAt: Number(parseGnoScalar(issuedAt) ?? 0),
        status: String(parseGnoScalar(status) ?? ''),
        raw: trimmed
    };
}
function parseIssuedOf(raw) {
    const trimmed = raw.trim();
    if (!trimmed)
        throw new Error('Empty IssuedOf response');
    const inner = trimmed.slice(1, -1).trim();
    const parts = splitTopLevel(inner, ',');
    if (parts.length !== 2)
        return { count: 0, invoiced: 0, raw: trimmed };
    return {
        count: Number(parseGnoScalar(parts[0]) ?? 0),
        invoiced: Number(parseGnoScalar(parts[1]) ?? 0),
        raw: trimmed
    };
}
async function readEvalLegacy(realm, funcName, args) {
    const allowedRealm = ensureRealmAllowed(realm);
    const expression = buildReadExpression(funcName, args);
    validateEvalExpression(expression);
    const result = await qeval(allowedRealm, expression);
    const raw = typeof result === 'string' ? result.trim() : String(result ?? '');
    return { realm: allowedRealm, expression, raw };
}
export async function ensureStartupAllowlist() {
    const config = getConfig();
    if (!config.strictFuncsConfigured && !config.enableInvoiceTools) {
        return;
    }
    const realm = config.allowedRealms[0];
    if (!realm)
        throw new Error('No allowed realm configured');
    let rawFuncs;
    try {
        rawFuncs = await qfuncs(realm, { rpcUrl: config.rpcUrl, timeoutMs: 2000, attempts: 1 });
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`Startup allowlist RPC check skipped (offline/unavailable): ${message}`);
        return;
    }
    const parsedSigs = parseGnoFunctionSignatures(rawFuncs);
    const allowlists = config.allowedFuncs;
    guardAllowlistAgainstCurRealm(parsedSigs.map((entry) => entry.signature), allowlists);
    const forbidden = allowlists.filter((name) => name === 'Issue' ||
        name === 'Pay' ||
        name === 'Void' ||
        name === 'Release' ||
        name === 'Claim' ||
        name === 'WithdrawFees' ||
        name === 'SweepSurplus');
    if (forbidden.length > 0) {
        throw new Error(`Startup read-only validation failed: state-changing functions detected in allowlist: ${forbidden.join(', ')}`);
    }
}
export const INVOICE_TOOL_DEFINITIONS = [
    { name: 'invoices_render', description: 'Render the invoices realm view with vm/qrender.', inputSchema: { type: 'object', properties: { realm: { type: 'string' }, path: { type: 'string' } }, required: ['realm'] } },
    { name: 'invoices_is_overdue', description: 'Read one invoice using IsOverdue.', inputSchema: { type: 'object', properties: { realm: { type: 'string' }, issuer: { type: 'string', pattern: '^g1[a-z0-9]{38}$' }, id: { type: 'integer', minimum: 0 } }, required: ['realm', 'issuer', 'id'] } },
    { name: 'invoices_outstanding_from', description: 'Read OutstandingFrom.', inputSchema: { type: 'object', properties: { realm: { type: 'string' }, issuer: { type: 'string', pattern: '^g1[a-z0-9]{38}$' }, payer: { type: 'string', pattern: '^g1[a-z0-9]{38}$' } }, required: ['realm', 'issuer', 'payer'] } },
    { name: 'invoices_overdue_from', description: 'Read OverdueFrom.', inputSchema: { type: 'object', properties: { realm: { type: 'string' }, issuer: { type: 'string', pattern: '^g1[a-z0-9]{38}$' }, payer: { type: 'string', pattern: '^g1[a-z0-9]{38}$' } }, required: ['realm', 'issuer', 'payer'] } },
    { name: 'invoices_has_overdue_from', description: 'Read HasOverdueFrom.', inputSchema: { type: 'object', properties: { realm: { type: 'string' }, issuer: { type: 'string', pattern: '^g1[a-z0-9]{38}$' }, payer: { type: 'string', pattern: '^g1[a-z0-9]{38}$' } }, required: ['realm', 'issuer', 'payer'] } },
    { name: 'invoices_info', description: 'Read InvoiceInfo.', inputSchema: { type: 'object', properties: { realm: { type: 'string' }, issuer: { type: 'string', pattern: '^g1[a-z0-9]{38}$' }, id: { type: 'integer', minimum: 0 } }, required: ['realm', 'issuer', 'id'] } },
    { name: 'invoices_outstanding', description: 'Read Outstanding.', inputSchema: { type: 'object', properties: { realm: { type: 'string' }, issuer: { type: 'string', pattern: '^g1[a-z0-9]{38}$' }, id: { type: 'integer', minimum: 0 } }, required: ['realm', 'issuer', 'id'] } },
    { name: 'invoices_memo', description: 'Read Memo.', inputSchema: { type: 'object', properties: { realm: { type: 'string' }, issuer: { type: 'string', pattern: '^g1[a-z0-9]{38}$' }, id: { type: 'integer', minimum: 0 } }, required: ['realm', 'issuer', 'id'] } },
    { name: 'invoices_status', description: 'Read StatusOf.', inputSchema: { type: 'object', properties: { realm: { type: 'string' }, issuer: { type: 'string', pattern: '^g1[a-z0-9]{38}$' }, id: { type: 'integer', minimum: 0 } }, required: ['realm', 'issuer', 'id'] } },
    { name: 'invoices_has_invoice', description: 'Read HasInvoice.', inputSchema: { type: 'object', properties: { realm: { type: 'string' }, issuer: { type: 'string', pattern: '^g1[a-z0-9]{38}$' }, id: { type: 'integer', minimum: 0 } }, required: ['realm', 'issuer', 'id'] } },
    { name: 'invoices_open_of', description: 'Read OpenOf.', inputSchema: { type: 'object', properties: { realm: { type: 'string' }, issuer: { type: 'string', pattern: '^g1[a-z0-9]{38}$' } }, required: ['realm', 'issuer'] } },
    { name: 'invoices_records_of', description: 'Read RecordsOf.', inputSchema: { type: 'object', properties: { realm: { type: 'string' }, issuer: { type: 'string', pattern: '^g1[a-z0-9]{38}$' } }, required: ['realm', 'issuer'] } },
    { name: 'invoices_issued_of', description: 'Read IssuedOf.', inputSchema: { type: 'object', properties: { realm: { type: 'string' }, issuer: { type: 'string', pattern: '^g1[a-z0-9]{38}$' } }, required: ['realm', 'issuer'] } },
    { name: 'invoices_balance', description: 'Read BalanceOf.', inputSchema: { type: 'object', properties: { realm: { type: 'string' }, issuer: { type: 'string', pattern: '^g1[a-z0-9]{38}$' } }, required: ['realm', 'issuer'] } },
    { name: 'invoices_address', description: 'Read Address.', inputSchema: { type: 'object', properties: { realm: { type: 'string' } }, required: ['realm'] } },
    { name: 'invoices_height', description: 'Read Height.', inputSchema: { type: 'object', properties: { realm: { type: 'string' } }, required: ['realm'] } },
    { name: 'invoices_records', description: 'Read Records.', inputSchema: { type: 'object', properties: { realm: { type: 'string' } }, required: ['realm'] } },
    { name: 'invoices_issuers', description: 'Read Issuers.', inputSchema: { type: 'object', properties: { realm: { type: 'string' } }, required: ['realm'] } },
    { name: 'invoices_next_id', description: 'Read NextID.', inputSchema: { type: 'object', properties: { realm: { type: 'string' } }, required: ['realm'] } },
    { name: 'invoices_settled_total', description: 'Read SettledTotal.', inputSchema: { type: 'object', properties: { realm: { type: 'string' } }, required: ['realm'] } },
    { name: 'invoices_fees_accrued', description: 'Read FeesAccrued.', inputSchema: { type: 'object', properties: { realm: { type: 'string' } }, required: ['realm'] } },
    { name: 'invoices_liabilities', description: 'Read Liabilities.', inputSchema: { type: 'object', properties: { realm: { type: 'string' } }, required: ['realm'] } },
    { name: 'invoices_held', description: 'Read Held.', inputSchema: { type: 'object', properties: { realm: { type: 'string' } }, required: ['realm'] } },
    { name: 'invoices_surplus', description: 'Read Surplus.', inputSchema: { type: 'object', properties: { realm: { type: 'string' } }, required: ['realm'] } }
];
export async function handleInvoiceTool(toolName, rawArgs) {
    switch (toolName) {
        case 'invoices_render': {
            const parsed = renderSchema.parse(rawArgs);
            const allowedRealm = ensureRealmAllowed(parsed.realm);
            const result = await qrender(allowedRealm, parsed.path);
            return { realm: allowedRealm, path: parsed.path, text: toUntrustedText(result) };
        }
        case 'invoices_is_overdue': {
            const parsed = invoiceIdSchema.parse(rawArgs);
            const val = await readEvalLegacy(parsed.realm, 'IsOverdue', [validateAddress(parsed.issuer), parsed.id]);
            return { realm: val.realm, issuer: parsed.issuer, id: parsed.id, value: parseGnoScalar(val.raw) ?? false, raw: val.raw };
        }
        case 'invoices_outstanding_from': {
            const parsed = z.object({ realm: z.string().trim().min(1), issuer: addressSchema, payer: addressSchema }).parse(rawArgs);
            const val = await readEvalLegacy(parsed.realm, 'OutstandingFrom', [parsed.issuer, parsed.payer]);
            return { realm: val.realm, issuer: parsed.issuer, payer: parsed.payer, value: parseGnoScalar(val.raw) ?? 0, raw: val.raw };
        }
        case 'invoices_overdue_from': {
            const parsed = z.object({ realm: z.string().trim().min(1), issuer: addressSchema, payer: addressSchema }).parse(rawArgs);
            const val = await readEvalLegacy(parsed.realm, 'OverdueFrom', [parsed.issuer, parsed.payer]);
            return { realm: val.realm, issuer: parsed.issuer, payer: parsed.payer, value: parseGnoScalar(val.raw) ?? 0, raw: val.raw };
        }
        case 'invoices_has_overdue_from': {
            const parsed = z.object({ realm: z.string().trim().min(1), issuer: addressSchema, payer: addressSchema }).parse(rawArgs);
            const val = await readEvalLegacy(parsed.realm, 'HasOverdueFrom', [parsed.issuer, parsed.payer]);
            return { realm: val.realm, issuer: parsed.issuer, payer: parsed.payer, value: parseGnoScalar(val.raw) ?? false, raw: val.raw };
        }
        case 'invoices_info': {
            const parsed = invoiceIdSchema.parse(rawArgs);
            const val = await readEvalLegacy(parsed.realm, 'InvoiceInfo', [validateAddress(parsed.issuer), parsed.id]);
            return { realm: val.realm, issuer: parsed.issuer, id: parsed.id, value: parseInvoiceInfo(val.raw), raw: val.raw };
        }
        case 'invoices_outstanding': {
            const parsed = invoiceIdSchema.parse(rawArgs);
            const val = await readEvalLegacy(parsed.realm, 'Outstanding', [validateAddress(parsed.issuer), parsed.id]);
            return { realm: val.realm, issuer: parsed.issuer, id: parsed.id, value: parseGnoScalar(val.raw) ?? 0, raw: val.raw };
        }
        case 'invoices_memo': {
            const parsed = invoiceIdSchema.parse(rawArgs);
            const val = await readEvalLegacy(parsed.realm, 'Memo', [validateAddress(parsed.issuer), parsed.id]);
            return { realm: val.realm, issuer: parsed.issuer, id: parsed.id, value: toUntrustedText(String(parseGnoScalar(val.raw) ?? '')), raw: val.raw };
        }
        case 'invoices_status': {
            const parsed = invoiceIdSchema.parse(rawArgs);
            const val = await readEvalLegacy(parsed.realm, 'StatusOf', [validateAddress(parsed.issuer), parsed.id]);
            return { realm: val.realm, issuer: parsed.issuer, id: parsed.id, value: parseGnoScalar(val.raw) ?? '', raw: val.raw };
        }
        case 'invoices_has_invoice': {
            const parsed = invoiceIdSchema.parse(rawArgs);
            const val = await readEvalLegacy(parsed.realm, 'HasInvoice', [validateAddress(parsed.issuer), parsed.id]);
            return { realm: val.realm, issuer: parsed.issuer, id: parsed.id, value: parseGnoScalar(val.raw) ?? false, raw: val.raw };
        }
        case 'invoices_open_of': {
            const parsed = issuerSchema.parse(rawArgs);
            const val = await readEvalLegacy(parsed.realm, 'OpenOf', [validateAddress(parsed.issuer)]);
            return { realm: val.realm, value: parseGnoScalar(val.raw) ?? 0, raw: val.raw };
        }
        case 'invoices_records_of': {
            const parsed = issuerSchema.parse(rawArgs);
            const val = await readEvalLegacy(parsed.realm, 'RecordsOf', [validateAddress(parsed.issuer)]);
            return { realm: val.realm, value: parseGnoScalar(val.raw) ?? 0, raw: val.raw };
        }
        case 'invoices_issued_of': {
            const parsed = issuerSchema.parse(rawArgs);
            const val = await readEvalLegacy(parsed.realm, 'IssuedOf', [validateAddress(parsed.issuer)]);
            return { realm: val.realm, issuer: parsed.issuer, value: parseIssuedOf(val.raw), raw: val.raw };
        }
        case 'invoices_balance': {
            const parsed = issuerSchema.parse(rawArgs);
            const val = await readEvalLegacy(parsed.realm, 'BalanceOf', [validateAddress(parsed.issuer)]);
            return { realm: val.realm, issuer: parsed.issuer, value: parseGnoScalar(val.raw) ?? 0, raw: val.raw };
        }
        case 'invoices_address':
        case 'invoices_height':
        case 'invoices_records':
        case 'invoices_issuers':
        case 'invoices_next_id':
        case 'invoices_settled_total':
        case 'invoices_fees_accrued':
        case 'invoices_liabilities':
        case 'invoices_held':
        case 'invoices_surplus': {
            const fnMap = {
                invoices_address: 'Address',
                invoices_height: 'Height',
                invoices_records: 'Records',
                invoices_issuers: 'Issuers',
                invoices_next_id: 'NextID',
                invoices_settled_total: 'SettledTotal',
                invoices_fees_accrued: 'FeesAccrued',
                invoices_liabilities: 'Liabilities',
                invoices_held: 'Held',
                invoices_surplus: 'Surplus'
            };
            const parsed = realmSchema.parse(rawArgs);
            const val = await readEvalLegacy(parsed.realm, fnMap[toolName], []);
            return { realm: val.realm, value: parseGnoScalar(val.raw) ?? '', raw: val.raw };
        }
        default:
            return null;
    }
}
