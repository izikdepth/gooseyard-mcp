import { TtlLruCache } from './cache.js';
const PARSE_CACHE_TTL_MS = 300_000;
const parsedSourceCache = new TtlLruCache(512, 4 * 1024 * 1024);
const parsedSigCache = new TtlLruCache(512, 2 * 1024 * 1024);
function fastContentKey(prefix, content) {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    const len = content.length;
    // Cap sampling to <= 128 chars so cache lookups stay sub-microsecond on large .gno files
    const step = len > 128 ? Math.floor(len / 128) : 1;
    for (let i = 0; i < len; i += step) {
        const c = content.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 0x01000193);
        h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
    }
    return `${prefix}:${len}:${h1 >>> 0}:${h2 >>> 0}:${content.slice(0, 8)}:${content.slice(-8)}`;
}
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
    let spanStart = 0;
    let quote = null;
    let depth = 0;
    for (let i = 0; i < input.length; i += 1) {
        const ch = input[i];
        if (quote) {
            if (ch === quote && (quote === '`' || input[i - 1] !== '\\'))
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
        else if (ch === ',' && depth === 0) {
            const slice = input.slice(spanStart, i).trim();
            if (slice)
                parts.push(slice);
            spanStart = i + 1;
        }
    }
    const tail = input.slice(spanStart).trim();
    if (tail)
        parts.push(tail);
    return parts;
}
const TYPE_KEYWORD_SET = new Set(['func', 'struct', 'interface', 'map', 'chan']);
function splitNameAndType(group) {
    const trimmed = group.trim();
    if (!trimmed)
        return null;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s+([\s\S]+)$/.exec(trimmed);
    if (!m)
        return null;
    const candidateName = m[1];
    if (TYPE_KEYWORD_SET.has(candidateName)) {
        return null;
    }
    return { name: candidateName, type: m[2].trim() };
}
function parseParamListText(paramList) {
    if (!paramList.trim())
        return [];
    const groups = splitTopLevelCommas(paramList);
    const parsed = [];
    let pendingNames = [];
    for (const group of groups) {
        const trimmed = group.trim();
        if (!trimmed)
            continue;
        const named = splitNameAndType(trimmed);
        if (!named) {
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
 * so line-oriented doc comment attachment remains accurate. Uses fast slice spans instead
 * of char-by-char concatenation and short-circuits in O(1) when no block comment exists.
 */
export function stripGoBlockComments(source) {
    if (source.indexOf('/*') === -1)
        return source;
    const chunks = [];
    let spanStart = 0;
    let quote = null;
    let inLineComment = false;
    let inBlockComment = false;
    let blockNewlines = 0;
    for (let i = 0; i < source.length; i += 1) {
        const ch = source[i];
        const next = source[i + 1];
        if (inLineComment) {
            if (ch === '\n')
                inLineComment = false;
            continue;
        }
        if (inBlockComment) {
            if (ch === '\n') {
                blockNewlines += 1;
            }
            else if (ch === '*' && next === '/') {
                inBlockComment = false;
                chunks.push(blockNewlines > 0 ? '\n'.repeat(blockNewlines) : ' ');
                blockNewlines = 0;
                i += 1;
                spanStart = i + 1;
            }
            continue;
        }
        if (quote) {
            if (ch === quote && (quote === '`' || source[i - 1] !== '\\')) {
                quote = null;
            }
            continue;
        }
        if (ch === '/' && next === '/') {
            inLineComment = true;
            i += 1;
            continue;
        }
        if (ch === '/' && next === '*') {
            if (i > spanStart)
                chunks.push(source.slice(spanStart, i));
            inBlockComment = true;
            blockNewlines = 0;
            i += 1;
            continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') {
            quote = ch;
        }
    }
    if (!inBlockComment && spanStart < source.length) {
        chunks.push(source.slice(spanStart));
    }
    return chunks.join('');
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
    const cacheKey = fastContentKey('sig', text);
    const cached = parsedSigCache.get(cacheKey);
    if (cached)
        return cached;
    const results = [];
    let lines = [];
    if (text.startsWith('[') || text.startsWith('{')) {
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
    }
    else {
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
    parsedSigCache.set(cacheKey, results, PARSE_CACHE_TTL_MS, text.length * 2);
    return results;
}
export function extractGnoImports(content) {
    const cleaned = stripGoBlockComments(content);
    const imports = [];
    const seen = new Set();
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
        const parsed = parseGnoSourceFile(name, content);
        for (const imp of parsed.imports) {
            if (!imp.isStdlib)
                deps.add(imp.path);
        }
    }
    return Array.from(deps).sort();
}
function stripTrailingBodyBrace(text) {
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
        .map((l) => {
        const idx = l.indexOf('//');
        return (idx >= 0 ? l.slice(0, idx) : l).trim();
    })
        .filter(Boolean)
        .join(' ');
    return stripTrailingBodyBrace(joined)
        .replace(/\s*,\s*/g, ', ')
        .replace(/\(\s+/g, '(')
        .replace(/\s+\)/g, ')')
        .replace(/,\s*\)/g, ')')
        .replace(/\s+/g, ' ')
        .trim();
}
function hasCompleteFuncHeader(lines) {
    const joined = lines
        .map((l) => {
        const idx = l.indexOf('//');
        return idx >= 0 ? l.slice(0, idx) : l;
    })
        .join(' ');
    const openIdx = joined.indexOf('(');
    if (openIdx < 0)
        return false;
    const firstGroup = readBalancedGroup(joined, openIdx);
    if (!firstGroup)
        return false;
    const rest = joined.slice(firstGroup.closeIdx + 1).trimStart();
    if (rest.startsWith('(')) {
        const nameMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*/.exec(rest);
        if (!nameMatch) {
            const retGroup = readBalancedGroup(rest, 0);
            return Boolean(retGroup);
        }
    }
    const recvOrParams = parseSignatureParts(joined);
    if (!recvOrParams)
        return false;
    if (recvOrParams.rest.startsWith('(')) {
        const retGroup = readBalancedGroup(recvOrParams.rest, 0);
        return Boolean(retGroup);
    }
    return true;
}
const IMPORT_LINE_RE = /^(?:([A-Za-z_][A-Za-z0-9_]*|\.)\s+)?"([^"]+)"$/;
export function parseGnoSourceFile(file, content) {
    const cacheKey = fastContentKey(file, content);
    const cached = parsedSourceCache.get(cacheKey);
    if (cached)
        return cached;
    const cleanedContent = stripGoBlockComments(content);
    const lines = cleanedContent.split('\n');
    let packageName = '';
    let packageDoc = '';
    const imports = [];
    const seenImports = new Set();
    const decls = [];
    let commentBuf = [];
    let inImportBlock = false;
    const addImport = (alias, pkg) => {
        if (!seenImports.has(pkg)) {
            seenImports.add(pkg);
            imports.push({
                alias: alias || undefined,
                path: pkg,
                isStdlib: !pkg.startsWith('gno.land/')
            });
        }
    };
    const flushDoc = () => {
        if (commentBuf.length === 0)
            return '';
        const doc = commentBuf.join('\n').trim();
        commentBuf = [];
        return doc;
    };
    for (let i = 0; i < lines.length; i += 1) {
        const rawLine = lines[i];
        if (rawLine.length === 0) {
            if (commentBuf.length > 0)
                commentBuf = [];
            continue;
        }
        if (inImportBlock) {
            const commentIdx = rawLine.indexOf('//');
            const stripped = (commentIdx >= 0 ? rawLine.slice(0, commentIdx) : rawLine).trim();
            if (!stripped)
                continue;
            if (stripped === ')' || stripped.startsWith(')')) {
                inImportBlock = false;
                continue;
            }
            const m = IMPORT_LINE_RE.exec(stripped);
            if (m)
                addImport(m[1], m[2]);
            continue;
        }
        const ch0 = rawLine.charCodeAt(0);
        // Fast skip for indented lines (body statements, whitespace-only lines)
        if (ch0 === 9 || ch0 === 32 || ch0 === 125) {
            if (commentBuf.length > 0) {
                const trimmed = rawLine.trim();
                if (trimmed.startsWith('//')) {
                    commentBuf.push(trimmed.slice(2).trimStart());
                    continue;
                }
                commentBuf = [];
            }
            continue;
        }
        // `//` comment line at column 0
        if (ch0 === 47 && rawLine.charCodeAt(1) === 47) {
            const rest = rawLine.slice(2);
            commentBuf.push(rest.startsWith(' ') ? rest.slice(1) : rest.trimStart());
            continue;
        }
        // `package `
        if (!packageName && ch0 === 112 && rawLine.startsWith('package')) {
            const pkgMatch = /^package\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(rawLine);
            if (pkgMatch) {
                packageName = pkgMatch[1];
                packageDoc = flushDoc();
                continue;
            }
        }
        // `import ` or `import(`
        if (ch0 === 105 && rawLine.startsWith('import')) {
            if (commentBuf.length > 0)
                commentBuf = [];
            const afterImport = rawLine.slice(6).trim();
            if (afterImport.startsWith('(')) {
                const closeParen = afterImport.indexOf(')');
                if (closeParen !== -1) {
                    const inlineBody = afterImport.slice(1, closeParen).trim();
                    const m = IMPORT_LINE_RE.exec(inlineBody);
                    if (m)
                        addImport(m[1], m[2]);
                }
                else {
                    inImportBlock = true;
                }
                continue;
            }
            const commentIdx = afterImport.indexOf('//');
            const stripped = (commentIdx >= 0 ? afterImport.slice(0, commentIdx) : afterImport).trim();
            const m = IMPORT_LINE_RE.exec(stripped);
            if (m)
                addImport(m[1], m[2]);
            continue;
        }
        // `func`
        if (ch0 === 102 && /^func\b/.test(rawLine)) {
            const doc = flushDoc();
            const sigLines = [rawLine];
            while (!hasCompleteFuncHeader(sigLines) && i + 1 < lines.length && sigLines.length < 30) {
                i += 1;
                sigLines.push(lines[i]);
            }
            const sigLine = normalizeMultiLineSignature(sigLines);
            const parts = parseSignatureParts(sigLine);
            if (parts && parts.name.charCodeAt(0) >= 65 && parts.name.charCodeAt(0) <= 90) {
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
        // `type`
        if (ch0 === 116 && rawLine.startsWith('type')) {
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
        }
        // `const`
        if (ch0 === 99 && rawLine.startsWith('const')) {
            const constMatch = /^const\s+([A-Z][A-Za-z0-9_]*)\b/.exec(rawLine);
            if (constMatch) {
                const doc = flushDoc();
                decls.push({
                    kind: 'const',
                    name: constMatch[1],
                    signature: rawLine.trim(),
                    doc,
                    file
                });
                continue;
            }
        }
        // `var`
        if (ch0 === 118 && rawLine.startsWith('var')) {
            const varMatch = /^var\s+([A-Z][A-Za-z0-9_]*)\b/.exec(rawLine);
            if (varMatch) {
                const doc = flushDoc();
                decls.push({
                    kind: 'var',
                    name: varMatch[1],
                    signature: rawLine.trim(),
                    doc,
                    file
                });
                continue;
            }
        }
        if (commentBuf.length > 0)
            commentBuf = [];
    }
    const result = {
        packageName,
        packageDoc,
        imports,
        decls
    };
    parsedSourceCache.set(cacheKey, result, PARSE_CACHE_TTL_MS, content.length);
    return result;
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
