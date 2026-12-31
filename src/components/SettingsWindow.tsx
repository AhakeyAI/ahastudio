import { useEffect, useRef, useState } from 'react';
import { isSettingsSection } from '../lib/settings-sections';
import type { SettingsSection } from '../types';
import { SettingsContent, type SettingsTarget } from './settings/SettingsContent';
import { SettingsNav } from './settings/SettingsNav';
import './settings-window.css';

function initialSection(): SettingsSection {
  const focus = new URLSearchParams(window.location.search).get('focus');
  return isSettingsSection(focus) ? focus : 'appearance';
}

/** Settings in their own OS window; its native title bar carries the name and the close button. */
export function SettingsWindow() {
  const searchRef = useRef<HTMLInputElement>(null);
  const [section, setSection] = useState<SettingsSection>(initialSection);
  const [target, setTarget] = useState<SettingsTarget | null>(null);

  const select = (next: SettingsSection) => {
    setTarget(null);
    setSection(next);
  };
  useEffect(() => window.vibeMeet.settingsWindow.onFocusSection(select), []);

  return (
    <div className="settings-window">
      <SettingsNav
        section={section}
        onSelect={select}
        onOpenEntry={(entry) => {
          setTarget({ section: entry.section, settingId: entry.settingId, nonce: Date.now() });
          setSection(entry.section);
        }}
        searchRef={searchRef}
      />
      <SettingsContent section={section} onSectionChange={select} target={target} />
    </div>
  );
}
