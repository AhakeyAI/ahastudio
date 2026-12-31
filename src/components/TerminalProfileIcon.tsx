import { Terminal, GitBranch } from 'lucide-react';
import {
  CLI_RASTER_ICONS,
  ClaudeIcon,
  GeminiIcon,
  GrokIcon,
  OpenAIIcon,
  OpenCodeIcon,
  PiIcon,
  QwenIcon,
  type BrandIconProps,
} from './TerminalBrandIcons';

const BRAND_ICONS: Record<string, (props: BrandIconProps) => React.JSX.Element> = {
  claude: ClaudeIcon,
  codex: OpenAIIcon,
  gemini: GeminiIcon,
  grok: GrokIcon,
  opencode: OpenCodeIcon,
  pi: PiIcon,
  qwen: QwenIcon,
};

function isRasterCliId(id: string): id is keyof typeof CLI_RASTER_ICONS {
  return id in CLI_RASTER_ICONS;
}

export function TerminalProfileIcon({ id, size = 16 }: { id?: string; size?: number }) {
  const BrandIcon = id ? BRAND_ICONS[id] : undefined;
  if (BrandIcon) {
    return (
      <span className="terminal-profile-icon" style={{ width: size, height: size }} aria-hidden="true">
        <BrandIcon size={size} />
      </span>
    );
  }
  if (id && isRasterCliId(id)) {
    return (
      <span
        className={`terminal-profile-icon is-raster raster-${id}`}
        style={{ width: size, height: size }}
        aria-hidden="true"
      >
        <img src={CLI_RASTER_ICONS[id]} width={size} height={size} alt="" draggable={false} />
      </span>
    );
  }
  return (
    <span className={`terminal-profile-icon profile-${id ?? 'shell'}`} style={{ width: size, height: size }} aria-hidden="true">
      {id === 'git-bash' ? <GitBranch size={size} /> : <Terminal size={size} />}
    </span>
  );
}
