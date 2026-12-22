import type { FocusLocation, IndexedFiles } from './evidence.js';

// The ticket fixture and embedded workbench have known entry points. Do not
// boost these symbols or traverse host IPC while inspecting a user's Web app.
export const ticket = 'room-a/tickets.html';
type Include = (file: string, line: number, before?: number, after?: number) => void;

export function includeTicket(files: IndexedFiles, direct: FocusLocation[], styles: boolean, add: Include) {
  const lines = files.get(ticket);
  if (!lines) return;
  for (const loc of direct) add(ticket, loc.line, 0, 0);
  const script = lines.indexOf('<script>');
  if (script >= 0) add(ticket, script + 2, 0, 15);
  if (styles) add(ticket, 8, 1, 20);
}

export function includeWorkbenchIPC(files: IndexedFiles, related: Set<string>, add: Include) {
  const preload = 'electron/preload.cjs';
  const calls: string[] = [];
  files.get(preload)?.forEach((line, i) => {
    const binding = line.match(/^\s*(\w+):.*?invoke\(['"]([^'"]+)['"]/);
    if (!binding || !related.has(binding[1])) return;
    add(preload, i + 1, 0, 1);
    calls.push(binding[1]);
    const channel = binding[2], [prefix, action] = channel.split(':');
    for (const [file, lines] of files) {
      if (!file.startsWith('electron/ipc/')) continue;
      const pos = lines.findIndex(s => s.includes("'" + channel + "'") ||
        (file.endsWith('/' + prefix + '.ts') && s.includes("secure('" + action + "'")));
      if (pos < 0) continue;
      add(file, pos + 1, 1, 17);
      for (const match of lines.slice(pos, pos + 17).join('\n').matchAll(/\b(?:host|store|service)\.(\w+)\(/g)) {
        calls.push(match[1]);
      }
    }
  });
  return calls;
}

export function sampleBoost(text: string) {
  const domain = /\b(?:goal|repoPaths|repos|effectiveFolder|visibleFolders|filterLineageForFolder|bindRepo|setActive|isDefault|price)\b/.test(text);
  const binding = ['repoPaths: z.', 'transport.create', 'ensureOrchestratorSession =', 'agentSessions.create(']
    .some(pattern => text.includes(pattern));
  return (domain ? 4 : 0) + (binding ? 4 : 0);
}
