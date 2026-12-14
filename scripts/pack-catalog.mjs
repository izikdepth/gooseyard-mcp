#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const MAGIC = Buffer.from('GYPC0001', 'ascii');
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..');
const defaultJsonPath = path.join(repoRoot, 'api', 'catalog_data.json');
const defaultPackPath = path.join(repoRoot, 'api', 'catalog.pack');

function brotliHigh(buf) {
  return zlib.brotliCompressSync(buf, {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
      [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT
    }
  });
}

export function packCatalog(jsonPath = defaultJsonPath, packPath = defaultPackPath) {
  const raw = fs.readFileSync(jsonPath, 'utf8');
  const data = JSON.parse(raw);
  const assets = Array.isArray(data.assets) ? data.assets : [];

  const blobIndexByHash = new Map();
  const blobMeta = [];
  const compressedBlobs = [];
  let blobOffset = 0;

  function internBlob(text) {
    if (text === undefined || text === null) return null;
    if (text === '') return -1;
    const hash = crypto.createHash('sha256').update(text, 'utf8').digest('hex');
    const existing = blobIndexByHash.get(hash);
    if (existing !== undefined) return existing;

    const rawBuf = Buffer.from(text, 'utf8');
    const compBuf = brotliHigh(rawBuf);
    const id = blobMeta.length;
    blobIndexByHash.set(hash, id);
    blobMeta.push([blobOffset, compBuf.length, rawBuf.length]);
    compressedBlobs.push(compBuf);
    blobOffset += compBuf.length;
    return id;
  }

  const metaAssets = assets.map((asset) => {
    const fileBlobIds = {};
    for (const [fn, content] of Object.entries(asset.files ?? {})) {
      fileBlobIds[fn] = internBlob(content);
    }
    const docBlobId = internBlob(asset.doc);
    const limBlobId = internBlob(asset.limitations);
    const gnomodBlobId = internBlob(asset.gnomod);

    const { files: _f, doc, limitations: _l, gnomod: _g, ...rest } = asset;
    return {
      ...rest,
      docSnippet: (doc ?? '').slice(0, 600),
      fileBlobIds,
      docBlobId,
      limBlobId,
      gnomodBlobId
    };
  });

  const metaObj = {
    version: data.version,
    generated_at: data.generated_at,
    source: data.source,
    networks: data.networks,
    blobs: blobMeta,
    assets: metaAssets
  };

  const metaComp = brotliHigh(Buffer.from(JSON.stringify(metaObj), 'utf8'));
  const header = Buffer.alloc(16);
  MAGIC.copy(header, 0);
  header.writeUInt32LE(metaComp.length, 8);
  header.writeUInt32LE(blobMeta.length, 12);

  const outBuf = Buffer.concat([header, metaComp, ...compressedBlobs]);
  fs.writeFileSync(packPath, outBuf);
  return {
    inputBytes: Buffer.byteLength(raw),
    outputBytes: outBuf.length,
    metaBytes: metaComp.length,
    uniqueBlobs: blobMeta.length,
    assetCount: metaAssets.length
  };
}

export function unpackCatalog(packPath = defaultPackPath, jsonPath = defaultJsonPath) {
  const buf = fs.readFileSync(packPath);
  if (buf.subarray(0, 8).toString('ascii') !== 'GYPC0001') {
    throw new Error(`Invalid catalog pack header in ${packPath}`);
  }
  const metaLen = buf.readUInt32LE(8);
  const metaEnd = 16 + metaLen;
  const meta = JSON.parse(zlib.brotliDecompressSync(buf.subarray(16, metaEnd)).toString('utf8'));

  const decodedBlobs = meta.blobs.map(([offset, len]) =>
    zlib.brotliDecompressSync(buf.subarray(metaEnd + offset, metaEnd + offset + len)).toString('utf8')
  );
  const readBlob = (id) => (id === -1 ? '' : decodedBlobs[id]);

  const assets = meta.assets.map((entry) => {
    const files = {};
    for (const [fn, id] of Object.entries(entry.fileBlobIds ?? {})) {
      files[fn] = readBlob(id);
    }
    const { docSnippet: _ds, fileBlobIds: _fb, docBlobId, limBlobId, gnomodBlobId, ...rest } = entry;
    const out = { ...rest };
    if (docBlobId !== null && docBlobId !== undefined) out.doc = readBlob(docBlobId);
    if (limBlobId !== null && limBlobId !== undefined) out.limitations = readBlob(limBlobId);
    if (gnomodBlobId !== null && gnomodBlobId !== undefined) out.gnomod = readBlob(gnomodBlobId);
    out.files = files;
    return out;
  });

  const restored = {
    version: meta.version,
    generated_at: meta.generated_at,
    source: meta.source,
    networks: meta.networks,
    assets
  };
  if (jsonPath) {
    fs.writeFileSync(jsonPath, JSON.stringify(restored, null, 2), 'utf8');
  }
  return restored;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cmd = process.argv[2] || 'pack';
  if (cmd === 'pack') {
    const res = packCatalog();
    console.log('Packed catalog:', res);
  } else if (cmd === 'unpack') {
    const res = unpackCatalog();
    console.log('Unpacked catalog assets:', res.assets.length);
  } else if (cmd === 'verify') {
    const orig = JSON.parse(fs.readFileSync(defaultJsonPath, 'utf8'));
    const restored = unpackCatalog(defaultPackPath, null);
    if (orig.assets.length !== restored.assets.length) throw new Error('Asset count mismatch');
    for (let i = 0; i < orig.assets.length; i += 1) {
      const a = orig.assets[i];
      const b = restored.assets[i];
      if (a.import_path !== b.import_path || a.doc !== b.doc || a.limitations !== b.limitations || a.gnomod !== b.gnomod) {
        throw new Error(`Metadata mismatch on ${a.import_path}`);
      }
      if (JSON.stringify(a.files) !== JSON.stringify(b.files)) {
        throw new Error(`Files mismatch on ${a.import_path}`);
      }
    }
    console.log('Verified lossless round-trip for all', orig.assets.length, 'assets');
  } else {
    console.error('Usage: node scripts/pack-catalog.mjs <pack|unpack|verify>');
    process.exit(1);
  }
}
