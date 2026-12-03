#!/usr/bin/env node
// Acquires the 3D-Speaker CAM++ speaker-embedding ONNX model into
// public/voice-id/. The renderer fetches it via the dev server (and from
// dist/voice-id/ in the packaged app via Vite's public-asset pipeline).
//
// Idempotent — skips when the file already exists with the pinned SHA-256 digest.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, mkdirSync, statSync, unlinkSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { cachePath, ensureCacheDir, materializeFromCache } from './lib/asset-cache.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');
const outDir = join(repoRoot, 'public', 'voice-id');

const MODEL_NAME = '3dspeaker_campplus_sv_zh_en_16k.onnx';
// CAM++ from 3D-Speaker (200k trained on CN + EN common), pre-converted to ONNX.
// The previous sherpa-onnx mirror became 401/404; this welcomyou repo is the
// currently-reachable copy. ~28 MB. We rename to MODEL_NAME locally so the
// renderer URL (referenced from speaker-embedding.ts) stays stable.
const MIRRORS = [
  `https://hf-mirror.com/welcomyou/campplus-3dspeaker-200k-onnx/resolve/6265ff7af2a104d745b4389026ed9815c6c1c6ff/campplus_cn_en_common_200k.onnx`,
  `https://huggingface.co/welcomyou/campplus-3dspeaker-200k-onnx/resolve/6265ff7af2a104d745b4389026ed9815c6c1c6ff/campplus_cn_en_common_200k.onnx`,
];
const MODEL_BYTES = 28_283_928;
const MODEL_SHA256 = 'dd1740aa1e1ffa3895f96aef2166b8af2bb2ad09c00769dd275ee36aef6a2a7f';

function validModel(path) {
  return fileSize(path) === MODEL_BYTES && createHash('sha256').update(readFileSync(path)).digest('hex') === MODEL_SHA256;
}

function log(msg) {
  process.stdout.write(`[fetch-speaker] ${msg}\n`);
}

function fileSize(path) {
  try { return statSync(path).size; } catch { return -1; }
}

function downloadWithCurl(url, dest) {
  return new Promise((resolve, reject) => {
    const tmp = `${dest}.part`;
    const p = spawn(
      'curl',
      [
        '-fL',
        '--retry', '3',
        '--retry-delay', '2',
        '--connect-timeout', '20',
        '--progress-bar',
        '-o', tmp,
        url,
      ],
      { stdio: ['ignore', 'inherit', 'inherit'] },
    );
    p.on('error', reject);
    p.on('exit', (code) => {
      if (code === 0) {
        try { renameSync(tmp, dest); resolve(); }
        catch (e) { reject(e); }
      } else {
        try { unlinkSync(tmp); } catch { /* ignore */ }
        reject(new Error(`curl exit ${code}`));
      }
    });
  });
}

async function main() {
  mkdirSync(outDir, { recursive: true });
  const dest = join(outDir, MODEL_NAME);
  const existing = fileSize(dest);
  if (validModel(dest)) {
    log(`already present (${existing} bytes), skipping`);
    return;
  }
  if (existing > 0) {
    log(`existing model failed verification — re-downloading`);
    try { unlinkSync(dest); } catch { /* ignore */ }
  }

  // Reuse a previously-downloaded copy from the durable cache before hitting the network.
  const cached = cachePath('voice-id', MODEL_NAME);
  const cachedSize = fileSize(cached);
  if (validModel(cached)) {
    const how = materializeFromCache(cached, dest);
    log(`restored from cache (${how}): ${cached}`);
    return;
  }
  if (cachedSize > 0) {
    try { unlinkSync(cached); } catch { /* ignore */ }
  }

  ensureCacheDir('voice-id');
  let lastErr = null;
  for (const url of MIRRORS) {
    log(`downloading from ${url}`);
    try {
      // Download into the cache, then materialize into public/voice-id/.
      // Survives `rm -rf public/voice-id/` and fresh git checkouts.
      await downloadWithCurl(url, cached);
      const size = fileSize(cached);
      if (!validModel(cached)) {
        throw new Error('downloaded model failed size or SHA-256 verification');
      }
      const how = materializeFromCache(cached, dest);
      log(`done (${size} bytes) — cached at ${cached}, ${how}ed to ${dest}`);
      return;
    } catch (e) {
      lastErr = e;
      log(`mirror failed: ${e.message ?? e}`);
    }
  }
  throw lastErr ?? new Error('all mirrors failed');
}

// dev/build pass --optional so an offline machine still starts; packaging stays strict.
const optional = process.argv.includes('--optional');

main().catch((e) => {
  const message = e.message ?? String(e);
  if (optional) {
    process.stderr.write(
      `[fetch-speaker] skipped (optional): ${message}\n` +
        '[fetch-speaker] Voice lock will stay disabled until the model can be downloaded.\n'
    );
    process.exit(0);
  }
  process.stderr.write(`[fetch-speaker] FAILED: ${message}\n`);
  process.exit(1);
});
