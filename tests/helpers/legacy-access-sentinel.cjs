// Preloaded with `--require` so it runs in the main thread and in every worker thread (including
// the SQLite and search workers). Records any fs call that names a path inside AHA_SENTINEL_PATHS.
'use strict';
const fs = require('node:fs');
const { resolve, sep } = require('node:path');
const { fileURLToPath } = require('node:url');
const { threadId } = require('node:worker_threads');

const guarded = JSON.parse(process.env.AHA_SENTINEL_PATHS || '[]').map(p => normalize(p));
const log = process.env.AHA_SENTINEL_LOG;
const append = fs.appendFileSync;

function normalize(path) {
  const full = resolve(path);
  return process.platform === 'win32' ? full.toLowerCase() : full;
}

function asPath(value) {
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString();
  if (value instanceof URL && value.protocol === 'file:') return fileURLToPath(value);
  return undefined;
}

function hit(value) {
  const path = asPath(value);
  if (path === undefined) return false;
  const full = normalize(path);
  return guarded.some(p => full === p || full.startsWith(p + sep));
}

if (log) {
  append(log, JSON.stringify({ type: 'thread', threadId }) + '\n');
  for (const [owner, label] of [[fs, 'fs'], [fs.promises, 'fs.promises']]) {
    for (const name of Object.keys(owner)) {
      const original = owner[name];
      if (typeof original !== 'function' || /^[A-Z]/.test(name)) continue;
      const wrapped = function (...args) {
        for (const arg of args.slice(0, 2)) {
          if (hit(arg)) append(log, JSON.stringify({ type: 'touch', threadId, fn: `${label}.${name}`, path: asPath(arg) }) + '\n');
        }
        return original.apply(this, args);
      };
      Object.defineProperties(wrapped, Object.getOwnPropertyDescriptors(original));
      owner[name] = wrapped;
    }
  }
  require('node:module').syncBuiltinESMExports();
}
