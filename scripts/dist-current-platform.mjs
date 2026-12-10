#!/usr/bin/env node
// Runs the current-platform desktop packaging path. macOS needs explicit ad-hoc
// signing when no certificate is configured; other platforms use electron-builder directly.

import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildMacInstaller } from './build-mac-dmg.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const builderCli = join(root, 'node_modules', 'electron-builder', 'cli.js');

try {
  if (process.platform === 'darwin') {
    buildMacInstaller();
  } else {
    const built = spawnSync(process.execPath, [builderCli, '--publish', 'never'], {
      cwd: root,
      env: process.env,
      stdio: 'inherit',
    });
    if (built.error) throw built.error;
    if (built.status !== 0) throw new Error(`electron-builder exited with status ${built.status ?? 1}`);
  }
} catch (error) {
  console.error(`[dist] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
