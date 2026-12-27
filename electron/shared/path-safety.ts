const UNC_OR_DEVICE_PREFIX_RE = /^(?:[\\/]{2}|[\\/]\?\?(?:[\\/]|$))/;

/** True for UNC (`\\server\share`, `//server/share`) and Windows device/NT paths (`\\?\...`, `\??\...`). */
export function isUncOrDevicePath(candidate: string): boolean {
  return UNC_OR_DEVICE_PREFIX_RE.test(candidate.trim());
}


import { lstat, readlink, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, normalize, parse, resolve, sep } from 'node:path';

/** Resolve each link with a bounded chain; callers still check containment separately. */
export async function assertSymlinkChainSafe(targetPath: string): Promise<void> {
  let current = targetPath;
  for (let hop = 0; hop < 16; hop++) {
    if (isUncOrDevicePath(current) || (process.platform === 'win32' &&
      (current.replace(/^[a-zA-Z]:/, '').includes(':') || current.split(/[\\/]/).some(segment => /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)/i.test(segment))))) {
      throw new Error('unsafe_symlink_target');
    }
    const ls = await lstat(current);
    if (!ls.isSymbolicLink()) return;
    const raw = await readlink(current);
    const next = isAbsolute(raw) ? normalize(raw) : resolve(dirname(current), raw);
    if (isUncOrDevicePath(raw) || isUncOrDevicePath(next)) throw new Error('unsafe_symlink_target');
    current = next;
  }
  throw new Error('symlink_hop_limit');
}

/** macOS aliases /tmp through /private/tmp and /var through /private/var. */
export async function assertWorkspaceSymlinkChainSafe(targetPath: string): Promise<void> {
  const root = parse(targetPath).root;
  let current = root;
  for (const part of targetPath.slice(root.length).split(sep).filter(Boolean)) {
    current = resolve(current, part);
    const ls = await lstat(current);
    if (!ls.isSymbolicLink()) continue;
    await assertSymlinkChainSafe(current);
    const real = await realpath(current);
    if (!(process.platform === 'darwin' && ((current === '/var' && real === '/private/var') ||
      (current === '/tmp' && real === '/private/tmp')))) throw new Error('unsafe_symlink_target');
  }
}
