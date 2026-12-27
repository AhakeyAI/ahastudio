import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(import.meta.url);
const root = dirname(dirname(here));
const defaultDir = join(root, 'dist-electron/artifact-host/capture');

function dotnet(args) {
  const result = spawnSync('dotnet', args, {
    cwd: root,
    stdio: 'inherit',
    windowsHide: true,
    env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_GENERATE_ASPNET_CERTIFICATE: 'false' },
  });
  if (result.error || result.status !== 0)
    throw Error('Windows 单窗口组件构建失败，请检查 .NET 10 SDK 与 Windows 目标包', { cause: result.error });
}

export function buildWindowsCapture(arch = process.arch, dir = defaultDir, test = false) {
  if (!['x64', 'arm64'].includes(arch)) throw Error('Windows 单窗口组件仅支持 x64 或 ARM64');
  const temp = mkdtempSync(join(tmpdir(), 'aha-window-'));
  try {
    const common = ['--artifacts-path', temp, '-c', 'Release'];
    if (test) {
      dotnet(['build', 'native/window-capture-tests', ...common]);
      dotnet([join(temp, 'bin/WindowCaptureTests/release/WindowCaptureTests.dll')]);
    }
    const rid = 'win-' + arch;
    const out = join(temp, 'published');
    dotnet([
      'publish',
      'native/window-capture',
      ...common,
      '-o',
      out,
      '-p:RuntimeIdentifier=' + rid,
      '-p:DisableTransitiveFrameworkReferenceDownloads=true',
    ]);
    const exe = join(out, 'single-window.exe');
    const pe = readFileSync(exe);
    const offset = pe.readUInt32LE(60);
    if (
      pe.readUInt16LE(0) !== 0x5a4d ||
      pe.readUInt32LE(offset) !== 0x4550 ||
      pe.readUInt16LE(offset + 4) !== (arch === 'x64' ? 0x8664 : 0xaa64)
    )
      throw Error('Windows 组件架构不匹配');
    mkdirSync(dir, { recursive: true });
    copyFileSync(exe, join(dir, 'single-window.exe'));
    const assets = JSON.parse(readFileSync(join(temp, 'obj/WindowCapture/project.assets.json'), 'utf8'));
    const runtime = 'microsoft.netcore.app.runtime.' + rid;
    const version = Object.values(assets.project.frameworks)
      .flatMap((f) => f.downloadDependencies ?? [])
      .find((p) => p.name.toLowerCase() === runtime)
      ?.version.match(/\d+\.\d+\.\d+/)?.[0];
    const pack =
      version &&
      Object.keys(assets.packageFolders)
        .map((base) => join(base, runtime, version))
        .find((path) => existsSync(join(path, 'LICENSE.TXT')));
    if (!pack) throw Error('缺少 .NET 运行时许可文件');
    for (const file of ['LICENSE.TXT', 'THIRD-PARTY-NOTICES.TXT'])
      copyFileSync(join(pack, file), join(dir, 'dotnet-' + file));
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === here)
  buildWindowsCapture(process.argv[2], process.argv[3], true);
