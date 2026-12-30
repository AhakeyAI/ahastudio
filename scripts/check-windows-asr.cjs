const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { Arch } = require('electron-builder');

// npm omits native packages for other platforms. Refuse an incomplete installer
// even on a cross-build or when optional dependencies were skipped.
module.exports = async ({ electronPlatformName, arch, appOutDir }) => {
  if (electronPlatformName !== 'win32') return;
  const target = Arch[arch];
  const unpacked = join(appOutDir, 'resources', 'app.asar.unpacked');
  const native = join(unpacked, 'node_modules', 'sherpa-onnx-win-' + target);
  readFileSync(join(unpacked, 'dist-electron', 'artifact-host', 'room', 'windows-asr.cjs'));
  for (const name of ['sherpa-onnx.node', 'sherpa-onnx-c-api.dll', 'onnxruntime.dll', 'onnxruntime_providers_shared.dll']) {
    const file = readFileSync(join(native, name));
    const offset = file.readUInt32LE(60);
    if (file.readUInt16LE(0) !== 0x5a4d || file.readUInt32LE(offset) !== 0x4550 ||
        file.readUInt16LE(offset + 4) !== { x64: 0x8664, arm64: 0xaa64 }[target])
      throw Error('Windows 听写组件架构不匹配 ' + name);
  }
};
