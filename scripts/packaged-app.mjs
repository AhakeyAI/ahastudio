// Packaged-app locations derived from electron-builder.json, so release and smoke scripts follow
// the configured product name and output directory instead of hard-coding them.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

export function readBuilderConfig(configPath = join(repoRoot, 'electron-builder.json')) {
  return JSON.parse(readFileSync(configPath, 'utf8'));
}

export function builderProductName(config = readBuilderConfig()) {
  const name = config?.productName;
  if (typeof name !== 'string' || !name.trim()) throw new Error('electron-builder.json has no productName');
  return name;
}

export function releaseDir(config = readBuilderConfig(), root = repoRoot) {
  return resolve(root, config?.directories?.output ?? 'release');
}

/** `release/<mac-arm64|mac|mac-universal>/<productName>.app`. */
export function macAppPath({ outputDirName = 'mac-arm64', config = readBuilderConfig(), root = repoRoot } = {}) {
  return join(releaseDir(config, root), outputDirName, `${builderProductName(config)}.app`);
}

/** `release/win-unpacked/<productName>.exe`, from `electron-builder --win dir`. */
export function winUnpackedExePath({ config = readBuilderConfig(), root = repoRoot } = {}) {
  return join(releaseDir(config, root), 'win-unpacked', `${builderProductName(config)}.exe`);
}
