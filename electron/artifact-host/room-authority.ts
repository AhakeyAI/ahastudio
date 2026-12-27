import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { bindRoomPolicy } from './room-turn.js';

type Authority = {
  active: string | null;
  generation: number;
  scopes: { id: string; roots: string[] }[];
};

// Lock overlap is symmetric. Authorization is directional and follows the canonical target.
function contains(root: string, target: string) {
  try {
    const path = relative(realpathSync.native(root), target);
    return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
  } catch {
    return false;
  }
}

export function bindArtifactPolicy(
  cwd: string,
  authority: () => Authority,
  readOnly: (id: string) => boolean,
) {
  const bound = realpathSync.native(cwd);
  const first = statSync(bound, { bigint: true });
  const policy = bindRoomPolicy(() => {
    const { active, generation, scopes } = authority();
    const now = statSync(bound, { bigint: true });
    if (
      !active ||
      now.dev !== first.dev ||
      now.ino !== first.ino ||
      now.birthtimeNs !== first.birthtimeNs ||
      realpathSync.native(cwd) !== bound
    )
      return { id: null, readOnly: true };
    const owners = scopes.filter((scope) => scope.roots.some((root) => contains(root, bound)));
    const unique = owners.length === 1 && owners[0].id === active;
    return { id: active + ':' + generation, readOnly: !unique || readOnly(active) };
  });
  return Object.assign(policy, {
    canPreviewBuild: () => {
      if (!policy.owns()) return false;
      const { active, scopes } = authority();
      return scopes.some(
        (scope) =>
          scope.id === active &&
          scope.roots.some((root) => {
            try {
              return realpathSync.native(root) === bound;
            } catch {
              return false;
            }
          }),
      );
    },
  });
}
