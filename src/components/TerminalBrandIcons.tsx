import React from 'react';

export interface BrandIconProps {
  size?: number;
  monochrome?: boolean;
}

/** Bundled raster artwork for CLIs without a standalone vector mark. */
export const CLI_RASTER_ICONS: Readonly<Record<'antigravity' | 'kimi' | 'qoder', string>> = {
  antigravity: new URL('../assets/cli-icons/antigravity.png', import.meta.url).href,
  kimi: new URL('../assets/cli-icons/kimi.jpeg', import.meta.url).href,
  qoder: new URL('../assets/cli-icons/qoder.png', import.meta.url).href,
};

// Adapted from Orca status-bar/accounts/provider-icons.tsx. MIT, Copyright (c) 2026 Lovecast Inc.
export function OpenAIIcon({ size = 14 }: BrandIconProps): React.JSX.Element {
  return (
    <svg
      className="openai-icon"
      fill="currentColor"
      fillRule="evenodd"
      height={size}
      width={size}
      viewBox="0 0 24 24"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path d="M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z" />
    </svg>
  );
}

export function ClaudeIcon({ size = 14, monochrome = false }: BrandIconProps): React.JSX.Element {
  return (
    <svg className="claude-icon" height={size} width={size} viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
      <path
        d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z"
        fill={monochrome ? 'currentColor' : '#D97757'}
        fillRule="nonzero"
      />
    </svg>
  );
}

// Adapted from Orca agent/icons/agent-icon-glyphs.tsx (opencode.ai/favicon.svg). MIT, Copyright (c) 2026 Lovecast Inc.
export function OpenCodeIcon({ size = 14 }: BrandIconProps): React.JSX.Element {
  return (
    <svg className="opencode-icon" fill="none" height={size} width={size} viewBox="64 64 384 384" xmlns="http://www.w3.org/2000/svg">
      <path d="M320 224V352H192V224H320Z" fill="currentColor" fillOpacity="0.32" />
      <path
        clipRule="evenodd"
        d="M384 416H128V96H384V416ZM320 160H192V352H320V160Z"
        fill="currentColor"
        fillRule="evenodd"
      />
    </svg>
  );
}

// Adapted from Orca agent/icons/agent-icon-glyphs.tsx (pi.dev/favicon.svg). MIT, Copyright (c) 2026 Lovecast Inc.
export function PiIcon({ size = 14 }: BrandIconProps): React.JSX.Element {
  return (
    <svg className="pi-icon" fill="currentColor" height={size} width={size} viewBox="120 120 560 560" xmlns="http://www.w3.org/2000/svg">
      <path
        d="M165.29 165.29 H517.36 V400 H400 V517.36 H282.65 V634.72 H165.29 Z M282.65 282.65 V400 H400 V282.65 Z"
        fillRule="evenodd"
      />
      <path d="M517.36 400 H634.72 V634.72 H517.36 Z" />
    </svg>
  );
}

// Adapted from Orca agent/icons/agent-icon-glyphs.tsx. MIT, Copyright (c) 2026 Lovecast Inc.
export function GrokIcon({ size = 14 }: BrandIconProps): React.JSX.Element {
  return (
    <svg className="grok-icon" fill="none" height={size} width={size} viewBox="0 -1 35 35" xmlns="http://www.w3.org/2000/svg">
      <path
        d="M13.2371 21.0407L24.3186 12.8506C24.8619 12.4491 25.6384 12.6057 25.8973 13.2294C27.2597 16.5185 26.651 20.4712 23.9403 23.1851C21.2297 25.8989 17.4581 26.4941 14.0108 25.1386L10.2449 26.8843C15.6463 30.5806 22.2053 29.6665 26.304 25.5601C29.5551 22.3051 30.562 17.8683 29.6205 13.8673L29.629 13.8758C28.2637 7.99809 29.9647 5.64871 33.449 0.844576C33.5314 0.730667 33.6139 0.616757 33.6964 0.5L29.1113 5.09055V5.07631L13.2343 21.0436"
        fill="currentColor"
      />
      <path
        d="M10.9503 23.0313C7.07343 19.3235 7.74185 13.5853 11.0498 10.2763C13.4959 7.82722 17.5036 6.82767 21.0021 8.2971L24.7595 6.55998C24.0826 6.07017 23.215 5.54334 22.2195 5.17313C17.7198 3.31926 12.3326 4.24192 8.67479 7.90126C5.15635 11.4239 4.0499 16.8403 5.94992 21.4622C7.36924 24.9165 5.04257 27.3598 2.69884 29.826C1.86829 30.7002 1.0349 31.5745 0.36364 32.5L10.9474 23.0341"
        fill="currentColor"
      />
    </svg>
  );
}

// Brand path from Simple Icons (CC0).
export function QwenIcon({ size = 14, monochrome = false }: BrandIconProps): React.JSX.Element {
  return (
    <svg className="qwen-icon" fill={monochrome ? 'currentColor' : '#6950EF'} height={size} width={size} viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
      <path d="M23.919 14.545 20.817 9.17l1.47-2.544a.56.56 0 0 0 0-.566l-1.633-2.83a.57.57 0 0 0-.49-.283h-6.207L12.487.402a.57.57 0 0 0-.49-.284H8.732a.56.56 0 0 0-.49.284L5.139 5.775h-2.94a.56.56 0 0 0-.49.284L.077 8.887a.56.56 0 0 0 0 .567L3.18 14.83l-1.47 2.545a.56.56 0 0 0 0 .566l1.634 2.83a.57.57 0 0 0 .49.283h6.205l1.47 2.545a.57.57 0 0 0 .49.284h3.266a.57.57 0 0 0 .49-.284l3.104-5.375h2.94a.57.57 0 0 0 .49-.283l1.634-2.828a.55.55 0 0 0-.004-.568M8.733.686l1.634 2.828-1.634 2.828H21.8L20.164 9.17H7.425L5.63 6.06Zm1.306 19.801-6.205-.002 1.634-2.83h3.265L2.201 6.344h3.267q3.182 5.517 6.367 11.032zm10.124-5.66L18.53 12l-6.532 11.315-1.634-2.83c2.129-3.673 4.25-7.351 6.373-11.028h3.592l3.102 5.374z" />
    </svg>
  );
}

const GEMINI_STAR_PATH =
  'M12 1.5C12.55 7.1 16.9 11.45 22.5 12C16.9 12.55 12.55 16.9 12 22.5C11.45 16.9 7.1 12.55 1.5 12C7.1 11.45 11.45 7.1 12 1.5Z';

export function GeminiIcon({ size = 14, monochrome = false }: BrandIconProps): React.JSX.Element {
  const uid = React.useId().replace(/:/g, '');
  if (monochrome) {
    return (
      <svg className="gemini-icon" height={size} width={size} viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
        <path d={GEMINI_STAR_PATH} fill="currentColor" />
      </svg>
    );
  }
  const redId = `${uid}-r`;
  const yellowId = `${uid}-y`;
  const greenId = `${uid}-g`;
  return (
    <svg className="gemini-icon" height={size} width={size} viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <radialGradient id={redId} cx="46%" cy="6%" r="46%">
          <stop offset="0%" stopColor="#EA4335" />
          <stop offset="45%" stopColor="#EA4335" stopOpacity="0.95" />
          <stop offset="100%" stopColor="#EA4335" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={yellowId} cx="6%" cy="50%" r="48%">
          <stop offset="0%" stopColor="#FBBC05" />
          <stop offset="42%" stopColor="#FBBC05" stopOpacity="0.95" />
          <stop offset="100%" stopColor="#FBBC05" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={greenId} cx="46%" cy="94%" r="46%">
          <stop offset="0%" stopColor="#34A853" />
          <stop offset="42%" stopColor="#34A853" stopOpacity="0.95" />
          <stop offset="100%" stopColor="#34A853" stopOpacity="0" />
        </radialGradient>
      </defs>
      <path d={GEMINI_STAR_PATH} fill="#4285F4" />
      <path d={GEMINI_STAR_PATH} fill={`url(#${redId})`} />
      <path d={GEMINI_STAR_PATH} fill={`url(#${greenId})`} />
      <path d={GEMINI_STAR_PATH} fill={`url(#${yellowId})`} />
    </svg>
  );
}
