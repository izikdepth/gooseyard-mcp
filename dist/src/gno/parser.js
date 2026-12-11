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
function readBalancedGroup(input, openIdx, openChar = '(', closeChar = ')') {
    if (input[openIdx] !== openChar)
        return null;
    let depth = 0;
    let quote = null;
    for (let i = openIdx; i < input.length; i += 1) {
        const ch = input[i];
        if (quote) {
            if (ch === quote && (quote === '`' || input[i - 1] !== '\\')) {
                quote = null;
            }
            continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') {
            quote = ch;
            continue;
        }
        if (ch === openChar)
            depth += 1;
        else if (ch === closeChar) {
            depth -= 1;
            if (depth === 0) {
                return { inner: input.slice(openIdx + 1, i), closeIdx: i };
            }
        }
    }
    return null;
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
            if (ch === quote && (quote === '`' || input[i - 1] !== '\\'))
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
function splitNameAndType(group) {
    const trimmed = group.trim();
    if (!trimmed)
        return null;
    // Find first top-level whitespace separating identifier name from type (e.g., `cb func(a int) bool` or `x []string`)
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s+([\s\S]+)$/.exec(trimmed);
    if (!m)
        return null;
    const candidateName = m[1];
    // Go type keywords that cannot be parameter names without a following type
    if (candidateName === 'func' || candidateName === 'struct' || candidateName === 'interface' || candidateName === 'map' || candidateName === 'chan') {
        return null;
    }
    return { name: candidateName, type: m[2].trim() };
}
function parseParamListText(paramList) {
    const groups = splitTopLevelCommas(paramList);
    const parsed = [];
    let pendingNames = [];
    for (const group of groups) {
        const trimmed = group.trim();
        if (!trimmed)
            continue;
        const named = splitNameAndType(trimmed);
        if (!named) {
            // Either an unnamed type (`string`, `func(int) bool`, `[]byte`) or a shared-type identifier (`a` in `a, b int64`)
            if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) {
                pendingNames.push(trimmed);
            }
            else {
                for (const orphan of pendingNames) {
                    parsed.push({ name: '', type: orphan });
                }
                pendingNames = [];
                parsed.push({ name: '', type: trimmed });
            }
        }
        else {
            for (const prev of pendingNames) {
                parsed.push({ name: prev, type: named.type });
            }
            pendingNames = [];
            parsed.push(named);
        }
    }
    for (const orphan of pendingNames) {
        parsed.push({ name: '', type: orphan });
    }
    return parsed;
}
/**
 * Strip Go block comments outside string/raw-string literals while preserving newlines
 * so line-oriented doc comment attachment remains accurate.
 */
export function stripGoBlockComments(source) {
    let out = '';
    let quote = null;
    let inLineComment = false;
    let inBlockComment = false;
    for (let i = 0; i < source.length; i += 1) {
        const ch = source[i];
        const next = source[i + 1];
        if (inLineComment) {
            out += ch;
            if (ch === '\n')
                inLineComment = false;
            continue;
        }
        if (inBlockComment) {
            if (ch === '*' && next === '/') {
                inBlockComment = false;
                out += '  ';
                i += 1;
            }
            else {
                out += ch === '\n' ? '\n' : ' ';
            }
            continue;
        }
        if (quote) {
            out += ch;
            if (ch === quote && (quote === '`' || source[i - 1] !== '\\')) {
                quote = null;
            }
            continue;
        }
        if (ch === '/' && next === '/') {
            inLineComment = true;
            out += '//';
            i += 1;
            continue;
        }
        if (ch === '/' && next === '*') {
            inBlockComment = true;
            out += '  ';
            i += 1;
            continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') {
            quote = ch;
        }
        out += ch;
    }
    return out;
}
function parseSignatureParts(line) {
    let cursor = line.trim();
    if (cursor.startsWith('func')) {
        if (!/^func(?:\s|\()/.test(cursor))
            return null;
        cursor = cursor.slice(4).trimStart();
    }
    let receiver;
    if (cursor.startsWith('(')) {
        const recvGroup = readBalancedGroup(cursor, 0);
        if (!recvGroup)
            return null;
        receiver = recvGroup.inner.trim();
        cursor = cursor.slice(recvGroup.closeIdx + 1).trimStart();
    }
    const nameMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*/.exec(cursor);
    if (!nameMatch)
        return null;
    const name = nameMatch[1];
    cursor = cursor.slice(nameMatch[0].length);
    if (!cursor.startsWith('('))
        return null;
    const paramGroup = readBalancedGroup(cursor, 0);
    if (!paramGroup)
        return null;
    const rest = cursor.slice(paramGroup.closeIdx + 1).trim();
    return { name, receiver, paramStr: paramGroup.inner, rest };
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
        const parts = parseSignatureParts(line);
        if (!parts)
            continue;
        const { name, paramStr, rest } = parts;
        const params = parseParamListText(paramStr);
        const paramParts = splitTopLevelCommas(paramStr);
        const firstParam = paramParts[0] ?? null;
        const isCrossing = firstParam === 'cur realm' ||
            firstParam === 'rlm realm' ||
            Boolean(params[0] && isRealmType(params[0].type));
        const usesSecondaryRealm = !isCrossing && params.slice(1).some((p) => isRealmType(p.type));
        const mutatesState = isCrossing || usesSecondaryRealm || /\bcur\s+realm\b/.test(line);
        let parsedResults = [];
        if (rest) {
            const inner = rest.startsWith('(') && rest.endsWith(')') ? rest.slice(1, -1) : rest;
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
    const cleaned = stripGoBlockComments(content);
    const imports = [];
    const seen = new Set();
    // Multi-line import blocks
    for (const blockMatch of cleaned.matchAll(/^\s*import\s*\(([\s\S]*?)\)/gm)) {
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
    for (const lineMatch of cleaned.matchAll(/^\s*import\s+(?:([A-Za-z_][A-Za-z0-9_]*|\.)\s+)?"([^"]+)"/gm)) {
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
function stripTrailingBodyBrace(text) {
    // Find `{` at paren depth 0 that opens the function body (not `interface{...}` / `struct{...}` inside params/return)
    let parenDepth = 0;
    let quote = null;
    for (let i = 0; i < text.length; i += 1) {
        const ch = text[i];
        if (quote) {
            if (ch === quote && (quote === '`' || text[i - 1] !== '\\'))
                quote = null;
            continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') {
            quote = ch;
            continue;
        }
        if (ch === '(')
            parenDepth += 1;
        else if (ch === ')')
            parenDepth = Math.max(0, parenDepth - 1);
        else if (ch === '{' && parenDepth === 0) {
            // If previous token was `interface` or `struct`, keep scanning; otherwise this opens the body
            const prefix = text.slice(0, i).trimEnd();
            if (!/(?:interface|struct)$/.test(prefix)) {
                return text.slice(0, i).trim();
            }
        }
    }
    return text.trim();
}
function normalizeMultiLineSignature(rawLines) {
    const joined = rawLines
        .map((l) => l.replace(/\/\/.*$/, '').trim())
        .filter(Boolean)
        .join(' ');
    const cleaned = stripTrailingBodyBrace(joined)
        .replace(/\s*,\s*/g, ', ')
        .replace(/\(\s+/g, '(')
        .replace(/\s+\)/g, ')')
        .replace(/,\s*\)/g, ')')
        .replace(/\s+/g, ' ')
        .trim();
    return cleaned;
}
function hasCompleteFuncHeader(lines) {
    const joined = lines.map((l) => l.replace(/\/\/.*$/, '')).join(' ');
    const openIdx = joined.indexOf('(');
    if (openIdx < 0)
        return false;
    // Must have balanced param/receiver parens and either `{` or end of header
    const firstGroup = readBalancedGroup(joined, openIdx);
    if (!firstGroup)
        return false;
    let rest = joined.slice(firstGroup.closeIdx + 1).trimStart();
    if (rest.startsWith('(')) {
        // Wait — receiver was firstGroup, so look for func params next
        const nameMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*/.exec(rest);
        if (!nameMatch) {
            // Actually firstGroup might be params and rest is multi-return `(a, b)`
            const retGroup = readBalancedGroup(rest, 0);
            return Boolean(retGroup);
        }
    }
    // Check if a second `(` exists for method params
    const recvOrParams = parseSignatureParts(joined);
    if (!recvOrParams)
        return false;
    if (recvOrParams.rest.startsWith('(')) {
        const retGroup = readBalancedGroup(recvOrParams.rest, 0);
        return Boolean(retGroup);
    }
    return true;
}
export function parseGnoSourceFile(file, content) {
    const cleanedContent = stripGoBlockComments(content);
    const lines = cleanedContent.split('\n');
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
        // Exported declarations (top-level only: no leading whitespace)
        if (!/^\s/.test(rawLine)) {
            if (/^func\b/.test(rawLine)) {
                const doc = flushDoc();
                const sigLines = [rawLine];
                while (!hasCompleteFuncHeader(sigLines) && i + 1 < lines.length && sigLines.length < 30) {
                    i += 1;
                    sigLines.push(lines[i]);
                }
                const sigLine = normalizeMultiLineSignature(sigLines);
                const parts = parseSignatureParts(sigLine);
                if (parts && /^[A-Z]/.test(parts.name)) {
                    decls.push({
                        kind: parts.receiver ? 'method' : 'func',
                        name: parts.name,
                        receiver: parts.receiver,
                        signature: sigLine,
                        doc,
                        file
                    });
                }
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
        imports: extractGnoImports(cleanedContent),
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
    // Find last whitespace at bracket/paren/quote depth 0 so `"hello world" string`,
    // `([]string{"a", "b"} []string)`, and `(struct{A int}{1} pkg.T)` split accurately.
    let depth = 0;
    let quote = null;
    let lastTopSpace = -1;
    for (let i = 0; i < trimmed.length; i += 1) {
        const ch = trimmed[i];
        if (quote) {
            if (ch === quote && (quote === '`' || trimmed[i - 1] !== '\\'))
                quote = null;
            continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') {
            quote = ch;
            continue;
        }
        if (ch === '(' || ch === '{' || ch === '[')
            depth += 1;
        else if (ch === ')' || ch === '}' || ch === ']')
            depth = Math.max(0, depth - 1);
        else if (/\s/.test(ch) && depth === 0) {
            lastTopSpace = i;
        }
    }
    if (lastTopSpace > 0) {
        const valPart = trimmed.slice(0, lastTopSpace).trim();
        const typePart = trimmed.slice(lastTopSpace + 1).trim();
        if (/^[A-Za-z0-9_.[\]*]+$/.test(typePart)) {
            return valPart;
        }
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
