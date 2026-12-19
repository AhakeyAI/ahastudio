#!/usr/bin/env node
// Builds macOS artifacts with a valid signature in both release and local environments.
// electron-builder 26 does not fall back to ad-hoc signing when no certificate exists;
// without an explicit `-` identity it leaves the bundled Electron linker signature in
// place, producing an app that fails `codesign --verify --deep --strict`.

import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { macAppPath } from './packaged-app.mjs';
import { verifyMacApp } from './verify-macos-signing.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const builderCli = join(root, 'node_modules', 'electron-builder', 'cli.js');

function keychainHasSigningIdentity() {
  if (process.platform !== 'darwin') return false;
  const result = spawnSync('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning'], {
    encoding: 'utf8',
  });
  if (result.error || result.status !== 0) return false;
  return !/^\s*0 valid identities found/m.test(result.stdout ?? '');
}

export function certificateSigningAvailable(env) {
  if (env.CSC_LINK || env.CSC_NAME) return true;
  if (env.CSC_IDENTITY_AUTO_DISCOVERY === 'false') return false;
  return keychainHasSigningIdentity();
}

function appOutputDirName(arch) {
  if (arch === 'arm64') return 'mac-arm64';
  if (arch === 'universal') return 'mac-universal';
  return 'mac';
}

export function buildMacInstaller({ arch = process.arch } = {}) {
  const useCertificate = certificateSigningAvailable(process.env);
  if (!useCertificate) {
    console.log('[mac-dmg] no signing certificate found; using an ad-hoc signature for this local/test artifact');
  }

  const builderArgs = [builderCli, '--mac', `--${arch}`, '--publish', 'never'];
  if (!useCertificate) builderArgs.push('-c.mac.identity=-');
  const built = spawnSync(process.execPath, builderArgs, {
    cwd: root,
    env: process.env,
    stdio: 'inherit',
  });
  if (built.error) throw built.error;
  if (built.status !== 0) throw new Error(`electron-builder exited with status ${built.status ?? 1}`);

  const appPath = macAppPath({ outputDirName: appOutputDirName(arch) });
  verifyMacApp(appPath, { allowAdhoc: !useCertificate });
}

const isMain = process.argv[1]
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  try {
    buildMacInstaller({ arch: 'arm64' });
  } catch (error) {
    console.error(`[mac-dmg] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
