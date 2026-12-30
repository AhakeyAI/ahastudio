import type React from 'react';
import {
  CLI_RASTER_ICONS,
  ClaudeIcon,
  GeminiIcon,
  GrokIcon,
  OpenAIIcon,
  OpenCodeIcon,
  PiIcon,
  QwenIcon,
} from './TerminalBrandIcons';

interface BackendAvatarProps {
  iconId: string;
  size?: number;
  speaking?: boolean;
  customAvatar?: string | null;
  className?: string;
}

type TileSurface = 'light' | 'dark' | 'brand' | 'neutral';

interface VectorTileSpec {
  kind: 'vector';
  surface: TileSurface;
  /** Fraction of tile width occupied by the vector glyph. */
  glyphScale: number;
  render: (glyphSize: number) => React.JSX.Element;
}

interface RasterTileSpec {
  kind: 'raster';
  surface: TileSurface;
  src: string;
  /** Full-bleed app icon artwork fills the tile; padded transparent marks sit inside a clean backdrop. */
  fit: 'cover' | 'contain';
}

type TileSpec = VectorTileSpec | RasterTileSpec;

const TILE_SPECS: Readonly<Record<string, TileSpec>> = {
  codex: {
    kind: 'vector',
    surface: 'light',
    glyphScale: 0.66,
    render: (glyphSize) => <OpenAIIcon size={glyphSize} />,
  },
  claude: {
    kind: 'vector',
    surface: 'brand',
    glyphScale: 0.68,
    render: (glyphSize) => <ClaudeIcon size={glyphSize} monochrome />,
  },
  opencode: {
    kind: 'vector',
    surface: 'dark',
    glyphScale: 0.68,
    render: (glyphSize) => <OpenCodeIcon size={glyphSize} />,
  },
  qoder: {
    kind: 'raster',
    surface: 'dark',
    src: CLI_RASTER_ICONS.qoder,
    fit: 'cover',
  },
  kimi: {
    kind: 'raster',
    surface: 'dark',
    src: CLI_RASTER_ICONS.kimi,
    fit: 'cover',
  },
  qwen: {
    kind: 'vector',
    surface: 'brand',
    glyphScale: 0.64,
    render: (glyphSize) => <QwenIcon size={glyphSize} monochrome />,
  },
  pi: {
    kind: 'vector',
    surface: 'dark',
    glyphScale: 0.64,
    render: (glyphSize) => <PiIcon size={glyphSize} />,
  },
  antigravity: {
    kind: 'raster',
    surface: 'light',
    src: CLI_RASTER_ICONS.antigravity,
    fit: 'contain',
  },
  grok: {
    kind: 'vector',
    surface: 'dark',
    glyphScale: 0.7,
    render: (glyphSize) => <GrokIcon size={glyphSize} />,
  },
  gemini: {
    kind: 'vector',
    surface: 'light',
    glyphScale: 0.72,
    render: (glyphSize) => <GeminiIcon size={glyphSize} />,
  },
};

/** Per-CLI rounded-square app icon tile for settings, hooks, and quick start lists. */
export function BackendAvatar({ iconId, size = 32, speaking, customAvatar, className }: BackendAvatarProps) {
  const tileClass = `backend-avatar-tile ${speaking ? 'backend-avatar-speaking' : ''} ${className ?? ''}`.trim();
  const boxStyle = { width: size, height: size };

  if (customAvatar) {
    return (
      <span className={tileClass} data-surface="neutral" style={boxStyle} aria-hidden="true">
        <img className="backend-avatar-media is-cover" src={customAvatar} alt={iconId} draggable={false} />
      </span>
    );
  }

  const spec = TILE_SPECS[iconId];
  if (spec?.kind === 'vector') {
    const glyphSize = Math.round(size * spec.glyphScale);
    return (
      <span
        className={tileClass}
        data-cli={iconId}
        data-surface={spec.surface}
        style={boxStyle}
        role="img"
        aria-label={iconId}
      >
        {spec.render(glyphSize)}
      </span>
    );
  }

  if (spec?.kind === 'raster') {
    return (
      <span
        className={tileClass}
        data-cli={iconId}
        data-surface={spec.surface}
        style={boxStyle}
        role="img"
        aria-label={iconId}
      >
        <img
          className={`backend-avatar-media ${spec.fit === 'cover' ? 'is-cover' : 'is-contain'}`}
          src={spec.src}
          alt=""
          draggable={false}
        />
      </span>
    );
  }

  const initial = iconId.trim().charAt(0).toUpperCase() || '?';
  return (
    <span
      className={tileClass}
      data-surface="neutral"
      style={{ ...boxStyle, fontSize: Math.round(size * 0.44) }}
      role="img"
      aria-label={iconId}
    >
      <span className="backend-avatar-initial">{initial}</span>
    </span>
  );
}
