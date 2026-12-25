import { useId, type ReactNode } from 'react';
import type { WorkstreamTemplateArt as ArtName } from '../../lib/workstream-templates';

/*
 * Line-and-dither drawings for the template dialog. Classes: `solid` ink fill, `paper` the panel's
 * own colour, `line` / `dash` strokes, `key` the single accent mark each drawing carries.
 */

function Branch({ dots }: { dots: string }) {
  return (
    <>
      <path className="line" d="M88 236 C112 236 100 112 128 112 H264 C292 112 280 236 312 236" />
      <path className="line is-heavy" d="M24 236 H330" />
      {[40, 88, 194].map((x) => <circle key={x} className="solid" cx={x} cy="236" r="13" />)}
      <rect className="dash" x="102" y="80" width="188" height="64" />
      {[144, 196, 248].map((x) => (
        <g key={x}>
          <circle className="paper" cx={x} cy="112" r="17" />
          <circle className="line" cx={x} cy="112" r="17" fill={dots} />
        </g>
      ))}
      <rect className="key" x="189" y="52" width="13" height="13" />
      <circle className="solid" cx="322" cy="236" r="25" />
      <path className="line is-paper" d="M311 237 L319 245 L334 228" />
    </>
  );
}

function Scan({ dots }: { dots: string }) {
  return (
    <>
      <path className="paper" d="M150 122 L320 40 V280 L150 198 Z" />
      <path d="M150 122 L320 40 V280 L150 198 Z" fill={dots} />
      <path className="dash" d="M150 122 L320 40 M150 198 L320 280" />
      <path className="solid" d="M16 142 H28 V136 H126 V184 H28 V178 H16 Z" />
      <rect className="paper" x="62" y="154" width="26" height="11" />
      <path className="paper is-edged" d="M126 136 L150 118 V202 L126 184 Z" />
      <circle className="line" cx="262" cy="160" r="38" />
      <rect className="solid" x="244" y="142" width="36" height="36" />
      <rect className="key" x="255" y="153" width="14" height="14" />
    </>
  );
}

function Migrate({ dots }: { dots: string }) {
  return (
    <>
      {[0, 1, 2].map((row) => (
        <g key={row}>
          <rect className="dash" x="32" y={76 + row * 60} width="92" height="44" />
          <rect className={row < 2 ? 'solid' : 'paper'} x="230" y={76 + row * 60} width="92" height="44" />
          {row === 2 && <rect className="line" x="230" y="196" width="92" height="44" fill={dots} />}
          {row < 2 && <path className="line is-paper" d={`M244 ${92 + row * 60} H288 M244 ${104 + row * 60} H270`} />}
          <path className="line" d={`M124 ${98 + row * 60} H222 M214 ${91 + row * 60} L222 ${98 + row * 60} L214 ${105 + row * 60}`} />
        </g>
      ))}
      <rect className="key" x="166" y="211" width="14" height="14" />
    </>
  );
}

function Explore({ dots }: { dots: string }) {
  return (
    <>
      <path className="line" d="M56 252 V60 M56 252 H312" />
      <path className="dash" d="M56 120 H312" />
      {[[92, 214], [128, 190], [164, 204], [200, 160], [236, 172]].map(([x, y]) => (
        <circle key={x} className="line" cx={x} cy={y} r="11" fill={dots} />
      ))}
      <path className="line" d="M92 214 L128 190 L200 160 L276 92" />
      <circle className="solid" cx="276" cy="92" r="21" />
      <rect className="key" x="269" y="85" width="14" height="14" />
    </>
  );
}

function Overlap({ dots }: { dots: string }) {
  return (
    <>
      <circle className="solid" cx="142" cy="132" r="80" />
      <circle className="paper" cx="208" cy="184" r="80" />
      <circle className="line" cx="208" cy="184" r="80" fill={dots} />
      <path className="paper" d="M132.9 211.5 A80 80 0 0 0 217.1 104.5 A80 80 0 0 0 132.9 211.5 Z" />
      <path className="dash" d="M174 112 V204 M136 158 H216" />
      <rect className="key" x="168" y="152" width="13" height="13" />
    </>
  );
}

function Hub({ dots }: { dots: string }) {
  return (
    <>
      <path className="line" d="M80 78 C128 78 112 160 150 160 M80 242 C128 242 112 160 150 160 M270 78 C222 78 238 160 200 160 M270 242 C222 242 238 160 200 160" />
      {[52, 216].map((y) => (
        <g key={y}>
          <rect className="solid" x="28" y={y} width="52" height="52" />
          <path className="line is-paper" d={`M40 ${y + 20} H66 M40 ${y + 31} H56`} />
          <rect className="dash" x="270" y={y} width="52" height="52" />
        </g>
      ))}
      <circle className="dash" cx="175" cy="160" r="58" />
      <rect className="paper" x="142" y="127" width="66" height="66" />
      <rect className="line" x="142" y="127" width="66" height="66" fill={dots} />
      <rect className="key" x="168" y="153" width="14" height="14" />
    </>
  );
}

function Pen({ dots }: { dots: string }) {
  return (
    <>
      <path className="line" d="M46 76 V62 H60 M290 62 H304 V76 M304 244 V258 H290 M60 258 H46 V244" />
      <path className="dash" d="M60 214 C112 238 146 208 178 188 S262 168 292 128" />
      <path className="paper is-edged" d="M190 58 L250 78 L244 112 L176 92 Z" />
      <path d="M190 58 L250 78 L244 112 L176 92 Z" fill={dots} />
      <path className="solid" d="M176 92 L244 112 L236 140 L178 196 L168 116 Z" />
      <path className="line is-paper" d="M180 190 L198 142" />
      <circle className="paper" cx="200" cy="136" r="8" />
      <rect className="key" x="171" y="192" width="13" height="13" />
    </>
  );
}

function Launch({ dots }: { dots: string }) {
  return (
    <>
      <path className="line is-heavy" d="M36 252 H112 V204 H188 V156 H264" />
      {[[36, 252], [112, 204], [188, 156]].map(([x, y], index) => (
        <g key={x}>
          <rect className="paper" x={x} y={y} width="76" height={272 - y} />
          <rect className="line" x={x} y={y} width="76" height={272 - y} fill={index === 2 ? undefined : dots} />
          <circle className="solid" cx={x + 38} cy={y - 18} r="10" />
        </g>
      ))}
      <path className="line is-heavy" d="M292 272 V60" />
      <path className="solid" d="M292 62 H346 L332 82 L346 102 H292 Z" />
      <rect className="key" x="306" y="75" width="14" height="14" />
    </>
  );
}

function Check({ dots }: { dots: string }) {
  return (
    <>
      <rect className="paper" x="76" y="48" width="170" height="220" />
      <rect className="line" x="76" y="48" width="170" height="220" />
      {[0, 1, 2, 3].map((row) => (
        <g key={row}>
          <rect className={row < 2 ? 'solid' : 'line'} x="98" y={76 + row * 44} width="20" height="20" {...(row < 2 ? {} : { fill: dots })} />
          {row < 2 && <path className="line is-paper" d={`M103 ${87 + row * 44} L107 ${91 + row * 44} L114 ${81 + row * 44}`} />}
          <path className={row < 2 ? 'line' : 'dash'} d={`M134 ${86 + row * 44} H${row % 2 ? 196 : 220}`} />
        </g>
      ))}
      <circle className="paper" cx="244" cy="206" r="46" />
      <circle className="line" cx="244" cy="206" r="46" fill={dots} />
      <path className="line is-heavy" d="M277 239 L312 274" />
      <rect className="key" x="237" y="199" width="14" height="14" />
    </>
  );
}

function Blank() {
  return (
    <>
      <rect className="dash" x="76" y="62" width="198" height="198" />
      {[[76, 62], [274, 62], [76, 260], [274, 260]].map(([x, y]) => (
        <rect key={`${x}-${y}`} className="solid" x={x - 5} y={y - 5} width="10" height="10" />
      ))}
      <path className="line" d="M175 128 V194 M142 161 H208" />
      <rect className="key" x="168" y="154" width="14" height="14" />
    </>
  );
}

const ART: Record<ArtName, (props: { dots: string }) => ReactNode> = {
  branch: Branch, scan: Scan, migrate: Migrate, explore: Explore, overlap: Overlap, hub: Hub, pen: Pen, launch: Launch, check: Check,
  blank: Blank,
};

export function WorkstreamTemplateArt({ name }: { name: ArtName }) {
  const patternId = `wst-dots-${useId().replace(/:/g, '')}`;
  const Drawing = ART[name];
  return (
    <svg key={name} className="wst-art" viewBox="0 0 356 320" aria-hidden="true" focusable="false">
      <defs>
        <pattern id={patternId} width="5" height="5" patternUnits="userSpaceOnUse">
          <rect className="dot" width="2.6" height="2.6" />
        </pattern>
      </defs>
      <Drawing dots={`url(#${patternId})`} />
    </svg>
  );
}
