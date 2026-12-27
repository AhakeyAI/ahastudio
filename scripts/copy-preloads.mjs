import {buildWindowsCapture} from './build-windows-capture.mjs';
// Copy non-TS runtime files referenced at runtime in dist-electron/.
import {spawnSync} from 'node:child_process';
import { cpSync,copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
cpSync(join(root,'electron/artifact-host/capture'),join(root,'dist-electron/artifact-host/capture'),{recursive:true});
const room=join(root,'dist-electron/artifact-host/room');
cpSync(join(root,'electron/artifact-host/room'),room,{recursive:true});
cpSync(join(root,'tests/fixtures/room-tickets.html'),join(room,'tickets.html'));
if(process.platform==='win32')buildWindowsCapture();
if(process.platform==='darwin'){
 const capture=join(root,'dist-electron/artifact-host/capture');
 const picker=spawnSync('/usr/bin/swiftc',[join(capture,'single-window.swift'),'-o',join(capture,'single-window')],{timeout:120000});
 if(picker.status!==0)console.warn('Single window picker unavailable',picker.stderr?.toString());

 const result=spawnSync('/usr/bin/swiftc',['-parse-as-library',join(room,'local-asr.swift'),'-o',join(room,'local-asr')],{timeout:120000});
 if(result.status!==0)console.warn('Local speech recognition unavailable on this build');
}
const files = [
  ['electron/artifact-host/probe.js', 'dist-electron/artifact-host/probe.js'],
  ['electron/preload.cjs', 'dist-electron/preload.cjs'],
  ['electron/agent/agent-hook-relay.cjs', 'dist-electron/agent/agent-hook-relay.cjs'],
  ['electron/agent-runtime/agent-mcp-server.cjs', 'dist-electron/agent-runtime/agent-mcp-server.cjs'],
  ['electron/terminal-daemon/windows-pipe-acl.ps1', 'dist-electron/terminal-daemon/windows-pipe-acl.ps1'],
];

for (const [srcRel, destRel] of files) {
  const src = join(root, srcRel);
  const dest = join(root, destRel);
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, dest);
}
