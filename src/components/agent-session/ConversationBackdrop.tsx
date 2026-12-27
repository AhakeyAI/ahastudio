import { memo, useId } from 'react';

// Static artwork shared by all empty tabs. Keep the horizon and reflection aligned at any aspect ratio.
function noise(n: number) {
  const value = Math.sin(n * 78.233 + 4.71) * 43758.5453;
  return value - Math.floor(value);
}

function ridge(heights: number[], seed: number, floor: number, trees = 0) {
  const points: string[] = [];
  for (let x = 0; x <= 1000; x++) {
    const t = x * (heights.length - 1) / 1000;
    const i = Math.min(Math.floor(t), heights.length - 2);
    let y = heights[i] + (heights[i + 1] - heights[i]) * (t - i);
    for (const scale of [23, 9, 4, 1]) {
      const k = Math.floor(x / scale) + seed;
      y += (noise(k) * (1 - x % scale / scale) + noise(k + 1) * (x % scale / scale) - 0.5) * Math.sqrt(scale) * 2;
    }
    const base = Math.min(y, floor);
    if (trees && y < floor - 3 && x % 4 === 0) {
      const h = trees * (0.16 + noise(x + seed) ** 3) * Math.min(1, (floor - y) / 38);
      const b = Math.round(base);
      const crown = Math.round(h * 0.46);
      points.push(`${x - 3},${b} ${x - 1},${b - crown} ${x - 2},${b - crown} ${x},${Math.round(base - h)} ${x + 2},${b - crown} ${x + 1},${b - crown} ${x + 3},${b}`);
    } else points.push(`${x},${base.toFixed(1)}`);
  }
  return `M0 ${floor} L${points.join(' ')} 1000 ${floor}Z`;
}

const ridges = [
  ridge([104, 129, 117, 143, 136, 152, 125, 161, 147, 171, 154, 160, 141, 153, 117, 130, 93], 7, 190),
  ridge([90, 119, 141, 150, 133, 167, 155, 169, 174, 186, 171, 181, 159, 128, 147, 112, 108], 28, 190),
  ridge([118, 144, 147, 170, 166, 178, 177, 183, 194, 201, 204, 187, 175, 169, 154, 152, 125], 54, 190, 6),
  ridge([148, 166, 174, 177, 196, 198, 220, 232, 228, 224, 227, 218, 197, 189, 178, 151, 142], 78, 207, 12),
  ridge([155, 200, 212, 227, 230, 244, 267, 288, 320, 315, 280, 258, 243, 232, 208, 204, 168], 99, 300, 28),
];

const stars = Array.from({ length: 170 }, (_, i) => {
  const x = noise(i) * 1000;
  const y = noise(i + 220) * 480;
  if (y > 220 && Math.abs(x - 500) < 255) return null;
  return <circle key={i} cx={x} cy={y} r={0.4 + noise(i + 500) ** 5 * 0.95} opacity={0.18 + noise(i + 800) * 0.64} />;
});

const reflection = Array.from({ length: 140 }, (_, i) => {
  const y = noise(i + 710) * 102;
  const x = 610 + (noise(i + 96) - 0.5) * (115 + y * 2.6);
  return <rect key={i} x={x} y={191 + y} width={2 + noise(i) * 35} height={0.4 + noise(i + 42)} opacity={noise(i + 32) * 0.48} />;
});

export const ConversationBackdrop = memo(function ConversationBackdrop() {
  const id = useId();
  return (
    <div className="asv-landscape" aria-hidden="true">
      <svg className="asv-stars" viewBox="0 0 1000 700" preserveAspectRatio="xMidYMin slice">{stars}</svg>
      <span className="asv-meteor" />
      <svg className="asv-moon" viewBox="0 0 48 48">
        <path d="M23 2A22 22 0 1 0 46 26A21 21 0 0 1 23 2Z" />
      </svg>
      <svg className="asv-valley" viewBox="0 0 1000 300" preserveAspectRatio="none">
        <defs>
          <linearGradient id={id} x2="0" y2="1">
            <stop stopColor="var(--dusk)" />
            <stop offset="1" stopColor="var(--workspace-bg)" />
          </linearGradient>
        </defs>
        <rect y="190" width="1000" height="110" fill={`url(#${id})`} opacity=".76" />
        <g fill="var(--sunset)">{reflection}</g>
        {ridges.map((path, index) => <path key={index} d={path} className={`asv-ridge-${index}`} />)}
      </svg>
    </div>
  );
});
