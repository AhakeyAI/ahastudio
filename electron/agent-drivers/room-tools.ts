import { lstatSync } from 'node:fs';
import { relative, resolve, sep, isAbsolute, join } from 'node:path';
import type { RoomRootBinding } from '../orchestration/agent-session-driver.js';
import { confinedWriteProblem } from '../orchestration/permission-policy.js';

export const ROOM_CLAUDE_READ_TOOLS: readonly string[] = ['Read', 'Grep', 'Glob', 'LS'];
export const ROOM_PI_READ_TOOLS = ['read', 'grep', 'find', 'ls'] as const;

export function roomToolDenial(binding?: RoomRootBinding) {
  return binding?.invalidated.aborted
    ? '项目目录已失效，已停止本轮写入，请重新绑定项目目录'
    : '讨论室禁止该工具或目录外写入';
}

// The room has no interactive approval surface. Only native single-path edits
// may bypass a prompt. In particular, shell, plugins and nested agents never do.
export function roomToolAllowed(
  driver: 'pi' | 'claude',
  policy: 'read-only' | 'workspace-write',
  root: string | null,
  cwd: string | undefined,
  tool: string,
  input: Record<string, unknown>,
  binding?: RoomRootBinding,
  approved?: readonly string[],
) {
  if (binding?.invalidated.aborted) return false;
  if (!root || (cwd && resolve(cwd) !== resolve(root)) || input.dangerouslyDisableSandbox) return false;
  if (tool === 'mcp__aha__OfficeEdit' && policy !== 'workspace-write') return false;
  if (tool.startsWith('mcp__aha__')) {
    return !!binding && binding.path === root && binding.valid() && !!approved?.includes(tool.slice('mcp__aha__'.length));
  }
  const readTools: readonly string[] = driver === 'pi' ? ROOM_PI_READ_TOOLS : ROOM_CLAUDE_READ_TOOLS;
  if (readTools.includes(tool)) return true;
  if (policy !== 'workspace-write') return false;
  if (driver === 'claude' && ['WebFetch', 'WebSearch'].includes(tool)) return true;
  if (!(driver === 'pi' ? ['edit', 'write'] : ['Edit', 'Write', 'MultiEdit']).includes(tool)) return false;
  // Never derive authority from the directory found at request time.
  if (!binding || binding.path !== root || !binding.valid()) return false;
  const path = driver === 'pi' ? input.path : input.file_path;
  if (typeof path !== 'string' || !path.trim() || path.trim() !== path || /^[~@]|[\0\r\n]/.test(path))
    return false;
  // Binary Office containers require the host's structured edit and version checks.
  if (/\.(?:docx|pptx|xlsx)$/i.test(path)) return false;
  // A symlink before a raw parent segment may resolve differently inside the CLI.
  if (path.split(sep).includes('..') || (process.platform === 'win32' && path.split('/').includes('..')))
    return false;
  if (process.platform === 'win32' && resolve(root, path).slice(2).includes(':')) return false;
  if (confinedWriteProblem({ toolName: tool, cwd: root, paths: [path] }, root)) return false;
  const rel = relative(root, resolve(root, path));
  if (!rel || isAbsolute(rel)) return false;
  // Refuse dangling links as well as existing links, hardlinks and control files.
  let current = root;
  for (const part of rel.split(sep)) {
    if (['..', '.git', '.claude', '.pi', '.aha'].includes(part.toLowerCase())) return false;
    current = join(current, part);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink > 1))) return false;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
  }
  return binding.valid();
}
