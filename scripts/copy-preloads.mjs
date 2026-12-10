// Copy non-TS runtime files referenced at runtime in dist-electron/.
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const files = [
  ['electron/collaboration/v1.schema.json', 'dist-electron/collaboration/v1.schema.json'],
  ['electron/collaboration/v2.schema.json', 'dist-electron/collaboration/v2.schema.json'],
  ['electron/collaboration/webrtc-bridge-preload.cjs', 'dist-electron/collaboration/webrtc-bridge-preload.cjs'],
  ['electron/collaboration/webrtc-bridge.html', 'dist-electron/collaboration/webrtc-bridge.html'],
  ['electron/collaboration/webrtc-bridge.js', 'dist-electron/collaboration/webrtc-bridge.js'],
  ['electron/preload.cjs', 'dist-electron/preload.cjs'],
  ['electron/agent/agent-hook-relay.cjs', 'dist-electron/agent/agent-hook-relay.cjs'],
  ['electron/swarm/swarm-mcp-server.cjs', 'dist-electron/swarm/swarm-mcp-server.cjs'],
  ['electron/workstream/workstream-mcp-server.cjs', 'dist-electron/workstream/workstream-mcp-server.cjs'],
  ['electron/terminal-daemon/windows-pipe-acl.ps1', 'dist-electron/terminal-daemon/windows-pipe-acl.ps1'],
];

for (const [srcRel, destRel] of files) {
  const src = join(root, srcRel);
  const dest = join(root, destRel);
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, dest);
}
