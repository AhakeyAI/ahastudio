import { memo } from 'react';
import { COORDINATOR, memberHue, type MemberActivity } from '../../lib/swarm-view-model';

// 12x9 pixel bee: k outline, b body, s stripe, w wing, e eye.
const BEE = [
  '....ww.ww...',
  '...wwwwwww..',
  '..kkkkkkkk..',
  '.kbbsbbsbbk.',
  'kebbsbbsbbbk',
  'kbbbsbbsbbbk',
  '.kbbsbbsbbk.',
  '..kkkkkkkk..',
  '...k....k...',
];

function palette(name: string): Record<string, string> {
  if (name === COORDINATOR) {
    return { k: '#3b2a10', b: '#f2b632', s: '#7a4a12', w: '#d9dde3', e: '#1b1b1b', bg: '#1d1f22', ring: '#5c4a1e' };
  }
  const hue = memberHue(name);
  return {
    k: `hsl(${hue} 45% 22%)`, b: `hsl(${hue} 70% 62%)`, s: `hsl(${hue} 55% 34%)`, w: 'rgba(255,255,255,0.92)',
    e: '#1b1b1b', bg: `hsl(${hue} 70% 92%)`, ring: `hsl(${hue} 50% 80%)`,
  };
}

/** A member's pixel-bee avatar; color comes from the name so every view agrees. */
export const SwarmAvatar = memo(function SwarmAvatar({
  name, size = 28, activity, retired, title,
}: { name: string; size?: number; activity?: MemberActivity; retired?: boolean; title?: string }) {
  const colors = palette(name);
  return (
    <span
      className={`swarm-avatar${retired ? ' is-retired' : ''}`}
      style={{ width: size, height: size, background: colors.bg, borderColor: colors.ring }}
      title={title ?? `@${name}`}
      aria-hidden={title ? undefined : true}
    >
      <svg viewBox="0 0 12 9" width={size * 0.72} height={size * 0.54} shapeRendering="crispEdges">
        {BEE.flatMap((row, y) => [...row].map((cell, x) => cell === '.' ? null : (
          <rect key={`${x}-${y}`} x={x} y={y} width={1} height={1} fill={colors[cell]} />
        )))}
      </svg>
      {activity && activity !== 'retired' && <i className={`swarm-avatar-dot is-${activity}`} />}
    </span>
  );
});

/** Three overlapped bees for the "All" chip of the team bar. */
export function SwarmAllAvatar({ names, size = 40 }: { names: string[]; size?: number }) {
  const shown = names.slice(0, 3);
  return (
    <span className="swarm-avatar is-all" style={{ width: size, height: size }}>
      {shown.map((name, i) => (
        <span key={name} className="swarm-all-bee" style={{ left: `${12 + (i % 2) * 34}%`, top: `${14 + Math.floor(i / 2) * 38 + (i === 1 ? 8 : 0)}%` }}>
          <SwarmAvatar name={name} size={size * 0.5} />
        </span>
      ))}
    </span>
  );
}
