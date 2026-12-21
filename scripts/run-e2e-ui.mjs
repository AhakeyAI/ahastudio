// Runner for the real-Electron UI E2E specs (tests/e2e-ui/*.spec.mjs): verifies the build outputs
// and the Electron binary exist, strips ELECTRON_RUN_AS_NODE, then runs the specs sequentially with
// node:test. Optional CLI args are substring filters on spec file names.

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');

const missing = [];
for (const file of ['dist/index.html', 'dist-electron/main.js', 'dist-electron/preload.cjs']) {
  if (!existsSync(join(root, file))) missing.push(file);
}
if (missing.length) {
  console.error(`[e2e-ui] missing build output: ${missing.join(', ')} — run \`npm run build\` first.`);
  process.exit(1);
}

const electronExe = process.platform === 'win32'
  ? join(root, 'node_modules', 'electron', 'dist', 'electron.exe')
  : join(root, 'node_modules', 'electron', 'dist', process.platform === 'darwin' ? 'Electron.app' : 'electron');
if (!existsSync(electronExe)) {
  console.error('[e2e-ui] the Electron binary is missing — run `node node_modules/electron/install.js` first.');
  process.exit(1);
}

const specDir = join(root, 'tests', 'e2e-ui');
const filters = process.argv.slice(2);
const specs = readdirSync(specDir)
  .filter((name) => /^\d+-.+\.spec\.mjs$/.test(name))
  .filter((name) => !filters.length || filters.some((filter) => name.includes(filter)))
  .sort()
  .map((name) => join(specDir, name));

if (!specs.length) {
  console.error(`[e2e-ui] no spec files matched${filters.length ? ` filters: ${filters.join(', ')}` : ''}.`);
  process.exit(1);
}

const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') delete env[key];
}

console.log(`[e2e-ui] running ${specs.length} spec(s): ${specs.map((spec) => spec.split(/[\\/]/).pop()).join(', ')}`);
const result = spawnSync(
  process.execPath,
  ['--import', './tests/register-electron-stub.mjs', '--test', '--test-concurrency=1', ...specs],
  { cwd: root, env, stdio: 'inherit' },
);
process.exit(result.status ?? 1);
