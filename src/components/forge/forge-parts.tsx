import { createContext, useContext, type CSSProperties } from 'react';
import { failureText, solvedInSettings } from '../../lib/forge-model';
import type { ForgeFailure } from '../../types';
import { Button } from '../ui';
import { openWebPage } from './ForgeMarkdown';

export const OpenForgeSettings = createContext<() => void>(() => {});

export function Avatar({ name }: { name: string }) {
  let hue = 0;
  for (const char of name) hue = (hue * 31 + char.charCodeAt(0)) % 360;
  return <span className="crv-avatar" style={{ '--crv-hue': hue } as CSSProperties} aria-hidden="true">{name.slice(0, 1).toUpperCase()}</span>;
}

export function FailureNotice({ failure, onRetry }: { failure: ForgeFailure; onRetry: () => void }) {
  const openSettings = useContext(OpenForgeSettings);
  return (
    <div className="crv-failure" role="alert">
      <p>{failureText(failure)}</p>
      <div>
        {failure.url && <Button size="sm" onClick={() => openWebPage(failure.url)}>去授权</Button>}
        {solvedInSettings(failure) && <Button variant="outline" size="sm" onClick={openSettings}>打开设置</Button>}
        <Button variant="outline" size="sm" onClick={onRetry}>重试</Button>
      </div>
    </div>
  );
}
