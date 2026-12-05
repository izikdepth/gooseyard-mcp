function isRealmType(rawType) {
    const t = rawType.trim();
    return t === 'realm' || t.includes('.uverse.realm');
}
function normalizeParamType(rawType) {
    const t = rawType.trim();
    return isRealmType(t) ? 'realm' : t;
}
function formatParam(p) {
    const rawType = String(p?.Type ?? '').trim();
    const realm = isRealmType(rawType);
    const type = normalizeParamType(rawType);
    const rawName = String(p?.Name ?? '').trim();
    const name = rawName && !rawName.startsWith('.') ? rawName : '';
    const formatted = name ? `${name} ${type}`.trim() : type;
    return { formatted, name, type, isRealm: realm };
}
function parseStructuredQfuncEntry(entry) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return null;
    }
    const obj = entry;
    const name = typeof obj.FuncName === 'string' ? obj.FuncName.trim() : '';
    if (!name)
        return null;
    const rawParams = Array.isArray(obj.Params) ? obj.Params : [];
    const rawResults = Array.isArray(obj.Results) ? obj.Results : [];
    const paramInfo = rawParams.map(formatParam).filter((p) => p.type !== '' || p.name !== '');
    const resultInfo = rawResults.map(formatParam).filter((r) => r.type !== '' || r.name !== '');
    const params = paramInfo.map(({ name: n, type: t }) => ({ name: n, type: t }));
    const results = resultInfo.map(({ name: n, type: t }) => ({ name: n, type: t }));
    const paramStr = paramInfo.map((p) => p.formatted).join(', ');
    const resParts = resultInfo.map((r) => r.formatted);
    const resSuffix = resParts.length === 0 ? '' : resParts.length === 1 ? ` ${resParts[0]}` : ` (${resParts.join(', ')})`;
    const firstParam = paramInfo[0]?.formatted ?? null;
    const isCrossing = Boolean(paramInfo[0]?.isRealm);
    const usesSecondaryRealm = !isCrossing && paramInfo.slice(1).some((p) => p.isRealm);
    const mutatesState = isCrossing || usesSecondaryRealm;
    return {
        signature: `${name}(${paramStr})${resSuffix}`,
        name,
        params,
        results,
        firstParam,
        isCrossing,
        usesSecondaryRealm,
        mutatesState
    };
}
function splitTopLevelCommas(input) {
    const parts = [];
    let current = '';
    let quote = null;
    let depth = 0;
    for (let i = 0; i < input.length; i += 1) {
        const ch = input[i];
        if (quote) {
            current += ch;
            if (ch === quote && input[i - 1] !== '\\')
                quote = null;
            continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') {
            quote = ch;
            current += ch;
            continue;
        }
        if (ch === '(' || ch === '{' || ch === '[')
            depth += 1;
        if (ch === ')' || ch === '}' || ch === ']')
            depth = Math.max(0, depth - 1);
        if (ch === ',' && depth === 0) {
            if (current.trim())
                parts.push(current.trim());
            current = '';
            continue;
        }
        current += ch;
    }
    if (current.trim())
        parts.push(current.trim());
    return parts;
}
function parseParamListText(paramList) {
    const groups = splitTopLevelCommas(paramList);
    const parsed = [];
    let pendingNames = [];
    for (const group of groups) {
        const tokens = group.trim().split(/\s+/).filter(Boolean);
        if (tokens.length === 0)
            continue;
        if (tokens.length === 1) {
            // Could be just a type, or a name in a shared-type list like `a, b int64`.
            // Treat as type unless we see a later typed entry; resolve retroactively if needed.
            pendingNames.push(tokens[0]);
        }
        else {
            const name = tokens[0];
            const type = tokens.slice(1).join(' ');
            for (const prev of pendingNames) {
                parsed.push({ name: prev, type });
            }
            pendingNames = [];
            parsed.push({ name, type });
        }
    }
    for (const orphan of pendingNames) {
        parsed.push({ name: '', type: orphan });
    }
    return parsed;
}
export function parseGnoFunctionSignatures(raw) {
    const text = String(raw ?? '').trim();
    if (!text)
        return [];
    const results = [];
    let lines = [];
    try {
        const parsed = JSON.parse(text);
        const items = Array.isArray(parsed)
            ? parsed
            : parsed && typeof parsed === 'object'
                ? Object.values(parsed)
                : [];
        for (const entry of items) {
            const structured = parseStructuredQfuncEntry(entry);
            if (structured) {
                results.push(structured);
            }
            else {
                lines.push(String(entry));
            }
        }
    }
    catch {
        lines = text
            .split('\n')
            .map((l) => l.trim())
            .filter(Boolean);
    }
    for (const line of lines) {
        const match = /^(?:func\s+)?(?:\([^)]+\)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)(.*)$/.exec(line);
        if (!match)
            continue;
        const [, name, paramStr, rest] = match;
        const params = parseParamListText(paramStr);
        const paramParts = splitTopLevelCommas(paramStr);
        const firstParam = paramParts[0] ?? null;
        const isCrossing = firstParam === 'cur realm' ||
            firstParam === 'rlm realm' ||
            Boolean(params[0] && isRealmType(params[0].type));
        const usesSecondaryRealm = !isCrossing && params.slice(1).some((p) => isRealmType(p.type));
        const mutatesState = isCrossing || usesSecondaryRealm || /\bcur\s+realm\b/.test(line);
        const trimmedRest = rest.trim();
        let parsedResults = [];
        if (trimmedRest) {
            const inner = trimmedRest.startsWith('(') && trimmedRest.endsWith(')') ? trimmedRest.slice(1, -1) : trimmedRest;
            parsedResults = parseParamListText(inner);
        }
        results.push({
            signature: line,
            name,
            params,
            results: parsedResults,
            firstParam,
            isCrossing,
            usesSecondaryRealm,
            mutatesState
        });
    }
    return results;
}
export function extractGnoImports(content) {
    const imports = [];
    const seen = new Set();
    // Multi-line import blocks
    for (const blockMatch of content.matchAll(/import\s*\(([\s\S]*?)\)/g)) {
        const block = blockMatch[1];
        for (const line of block.split('\n')) {
            const stripped = line.replace(/\/\/.*$/, '').trim();
            if (!stripped)
                continue;
            const m = /^(?:([A-Za-z_][A-Za-z0-9_]*|\.)\s+)?"([^"]+)"$/.exec(stripped);
            if (m && !seen.has(m[2])) {
                seen.add(m[2]);
                imports.push({
                    alias: m[1] || undefined,
                    path: m[2],
                    isStdlib: !m[2].startsWith('gno.land/')
                });
            }
        }
    }
    // Single-line imports
    for (const lineMatch of content.matchAll(/^\s*import\s+(?:([A-Za-z_][A-Za-z0-9_]*|\.)\s+)?"([^"]+)"/gm)) {
        const pkg = lineMatch[2];
        if (!seen.has(pkg)) {
            seen.add(pkg);
            imports.push({
                alias: lineMatch[1] || undefined,
                path: pkg,
                isStdlib: !pkg.startsWith('gno.land/')
            });
        }
    }
    return imports;
}
export function extractGnoDependencies(files) {
    const deps = new Set();
    for (const [name, content] of Object.entries(files)) {
        if (!name.endsWith('.gno') || name.endsWith('_test.gno') || name.endsWith('_filetest.gno'))
            continue;
        for (const imp of extractGnoImports(content)) {
            if (!imp.isStdlib)
                deps.add(imp.path);
        }
    }
    return Array.from(deps).sort();
}
export function parseGnoSourceFile(file, content) {
    const lines = content.split('\n');
    let packageName = '';
    let packageDoc = '';
    const decls = [];
    let commentBuf = [];
    const flushDoc = () => {
        const doc = commentBuf.join('\n').trim();
        commentBuf = [];
        return doc;
    };
    for (let i = 0; i < lines.length; i += 1) {
        const rawLine = lines[i];
        const trimmed = rawLine.trim();
        if (trimmed.startsWith('//')) {
            commentBuf.push(trimmed.replace(/^\/\/\s?/, ''));
            continue;
        }
        if (trimmed === '') {
            // Blank line breaks doc attachment
            commentBuf = [];
            continue;
        }
        if (!packageName) {
            const pkgMatch = /^package\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(trimmed);
            if (pkgMatch) {
                packageName = pkgMatch[1];
                packageDoc = flushDoc();
                continue;
            }
        }
        // Exported function or method (top-level only: no leading whitespace)
        if (!/^\s/.test(rawLine)) {
            const funcMatch = /^func\s+(?:\(([^)]+)\)\s+)?([A-Z][A-Za-z0-9_]*)\s*\(/.exec(rawLine);
            if (funcMatch) {
                const doc = flushDoc();
                const sigLine = rawLine.replace(/\s*\{.*$/, '').trim();
                decls.push({
                    kind: funcMatch[1] ? 'method' : 'func',
                    name: funcMatch[2],
                    receiver: funcMatch[1]?.trim(),
                    signature: sigLine,
                    doc,
                    file
                });
                continue;
            }
            const typeMatch = /^type\s+([A-Z][A-Za-z0-9_]*)\b/.exec(rawLine);
            if (typeMatch) {
                const doc = flushDoc();
                decls.push({
                    kind: 'type',
                    name: typeMatch[1],
                    signature: rawLine.replace(/\s*\{.*$/, ' { ... }').trim(),
                    doc,
                    file
                });
                continue;
            }
            const constMatch = /^const\s+([A-Z][A-Za-z0-9_]*)\b/.exec(rawLine);
            if (constMatch) {
                const doc = flushDoc();
                decls.push({
                    kind: 'const',
                    name: constMatch[1],
                    signature: trimmed,
                    doc,
                    file
                });
                continue;
            }
            const varMatch = /^var\s+([A-Z][A-Za-z0-9_]*)\b/.exec(rawLine);
            if (varMatch) {
                const doc = flushDoc();
                decls.push({
                    kind: 'var',
                    name: varMatch[1],
                    signature: trimmed,
                    doc,
                    file
                });
                continue;
            }
        }
        commentBuf = [];
    }
    return {
        packageName,
        packageDoc,
        imports: extractGnoImports(content),
        decls
    };
}
export function parseGnomodToml(raw) {
    const text = String(raw ?? '');
    const moduleMatch = /^\s*module\s*=\s*"([^"]+)"/m.exec(text);
    const gnoMatch = /^\s*gno\s*=\s*"([^"]+)"/m.exec(text);
    const creatorMatch = /^\s*creator\s*=\s*"([^"]+)"/m.exec(text);
    const heightMatch = /^\s*height\s*=\s*(\d+)/m.exec(text);
    const maxDepMatch = /^\s*max_deposit\s*=\s*"([^"]+)"/m.exec(text);
    return {
        module: moduleMatch?.[1],
        gno: gnoMatch?.[1],
        creator: creatorMatch?.[1],
        height: heightMatch ? Number(heightMatch[1]) : undefined,
        maxDeposit: maxDepMatch?.[1],
        raw: text
    };
}
export function parseGnoScalar(raw) {
    const value = raw.trim();
    if (!value)
        return '';
    if (value.startsWith('"') && value.endsWith('"')) {
        try {
            return JSON.parse(value);
        }
        catch {
            return value.slice(1, -1);
        }
    }
    if (/^(true|false)$/i.test(value))
        return value.toLowerCase() === 'true';
    if (/^-?\d+$/.test(value)) {
        const n = Number(value);
        return Number.isSafeInteger(n) ? n : value;
    }
    if (/^g1[a-z0-9]{38}$/.test(value))
        return value;
    return value;
}
function stripTypedSuffix(token) {
    const trimmed = token.trim();
    if (!trimmed)
        return '';
    // e.g. `"hello" string`, `42 int64`, `true bool`, `g1... address`
    if (trimmed.startsWith('"')) {
        let i = 1;
        while (i < trimmed.length) {
            if (trimmed[i] === '"' && trimmed[i - 1] !== '\\') {
                return trimmed.slice(0, i + 1);
            }
            i += 1;
        }
        return trimmed;
    }
    // If struct/slice/map literal, keep as-is
    if (/^(struct|\[|map\[)/.test(trimmed)) {
        return trimmed;
    }
    const match = /^(.+?)\s+([A-Za-z0-9_.[\]*]+)$/.exec(trimmed);
    if (match) {
        return match[1];
    }
    return trimmed;
}
export function parseGnoEvalOutput(raw) {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed)
        return '';
    if (!(trimmed.startsWith('(') && trimmed.endsWith(')'))) {
        return parseGnoScalar(trimmed);
    }
    const inner = trimmed.slice(1, -1).trim();
    if (!inner)
        return '';
    const parts = splitTopLevelCommas(inner);
    if (parts.length === 1) {
        return parseGnoScalar(stripTypedSuffix(parts[0]));
    }
    return parts.map((part) => parseGnoScalar(stripTypedSuffix(part)));
}
