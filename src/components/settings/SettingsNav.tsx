import {
  AudioLines, Bot, BrainCircuit, CornerDownLeft, GitPullRequest, Info, Network, Palette, RefreshCw, Search, Server,
  Activity, SlidersHorizontal, SquareTerminal, X, type LucideIcon,
} from 'lucide-react';
import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import { appUpdateClient, updateBadgeLabel } from '../../lib/app-update-client';
import {
  SETTINGS_GROUPS, SETTINGS_SECTIONS, searchSettings, settingsSectionLabel, type SettingsSearchEntry,
} from '../../lib/settings-sections';
import type { SettingsSection } from '../../types';

const ICONS: Record<SettingsSection, LucideIcon> = {
  appearance: Palette,
  terminal: SquareTerminal,
  'voice-input': AudioLines,
  'cli-agents': Bot,
  'agent-defaults': SlidersHorizontal,
  collaboration: Network,
  memory: BrainCircuit,
  environment: Server,
  hooks: Activity,
  forge: GitPullRequest,
  updates: RefreshCw,
  about: Info,
};

export function SettingsNav({ section, onSelect, onOpenEntry, searchRef, lead }: {
  section: SettingsSection;
  onSelect: (section: SettingsSection) => void;
  onOpenEntry: (entry: SettingsSearchEntry) => void;
  searchRef?: RefObject<HTMLInputElement>;
  /** Above the search field (the embedded view's back button). */
  lead?: ReactNode;
}) {
  const listId = useId();
  const listRef = useRef<HTMLUListElement>(null);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const { snapshot } = useSyncExternalStore(appUpdateClient.subscribe, appUpdateClient.getSnapshot);
  const updateBadge = updateBadgeLabel(snapshot);
  const searching = query.trim() !== '';
  const results = searching ? searchSettings(query) : [];
  const activeIndex = Math.min(active, Math.max(0, results.length - 1));

  useEffect(() => {
    listRef.current?.children[activeIndex]?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, query]);

  const reset = () => {
    setQuery('');
    setActive(0);
  };

  return (
    <nav className="settings-nav" aria-label="设置分区">
      {lead}
      <div className="settings-search">
        <Search size={14} aria-hidden="true" />
        <input
          ref={searchRef}
          type="text"
          role="combobox"
          aria-label="搜索设置"
          aria-autocomplete="list"
          aria-expanded={searching}
          aria-controls={searching ? listId : undefined}
          aria-activedescendant={results.length > 0 ? `${listId}-${activeIndex}` : undefined}
          placeholder="搜索设置"
          spellCheck={false}
          autoComplete="off"
          value={query}
          onChange={(event) => { setQuery(event.target.value); setActive(0); }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Escape' && query) {
              // The first Escape only leaves the search; the next one closes settings.
              event.preventDefault();
              reset();
            } else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && results.length > 0) {
              event.preventDefault();
              setActive((activeIndex + (event.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length);
            } else if (event.key === 'Enter' && results[activeIndex]) {
              event.preventDefault();
              onOpenEntry(results[activeIndex]);
            }
          }}
        />
        {query && (
          <button type="button" className="settings-search-clear" aria-label="清除搜索" onClick={() => { reset(); searchRef?.current?.focus(); }}>
            <X size={13} aria-hidden="true" />
          </button>
        )}
      </div>

      {searching ? (
        <>
          <ul ref={listRef} id={listId} className="settings-search-results" role="listbox" aria-label="搜索结果">
            {results.map((entry, index) => {
              const Icon = ICONS[entry.section];
              return (
                <li
                  key={`${entry.section}:${entry.settingId ?? ''}`}
                  id={`${listId}-${index}`}
                  role="option"
                  aria-selected={index === activeIndex}
                  onMouseMove={() => setActive(index)}
                  onClick={() => onOpenEntry(entry)}
                >
                  <Icon size={15} aria-hidden="true" />
                  <span className="settings-search-title">{entry.title}</span>
                  {entry.settingId && <span className="settings-search-section">{settingsSectionLabel(entry.section)}</span>}
                  {index === activeIndex && <CornerDownLeft size={12} className="settings-search-enter" aria-hidden="true" />}
                </li>
              );
            })}
          </ul>
          <p className={results.length > 0 ? 'settings-visually-hidden' : 'settings-search-empty'} role="status">
            {results.length > 0 ? `${results.length} 个结果` : `没有找到“${query.trim()}”`}
          </p>
        </>
      ) : (
        <div className="settings-nav-groups">
          {SETTINGS_GROUPS.map((group) => (
            <div key={group.id} className="settings-nav-group" role="group" aria-label={group.label}>
              <div className="settings-nav-group-label" aria-hidden="true">{group.label}</div>
              {SETTINGS_SECTIONS.filter((item) => item.group === group.id).map((item) => {
                const Icon = ICONS[item.id];
                return (
                  <button
                    key={item.id}
                    type="button"
                    data-section={item.id}
                    aria-current={section === item.id ? 'page' : undefined}
                    onClick={() => onSelect(item.id)}
                  >
                    <Icon size={15} aria-hidden="true" />
                    <span>{item.label}</span>
                    {item.id === 'updates' && updateBadge && (
                      <span className="settings-nav-dot" role="img" aria-label={updateBadge} title={updateBadge} />
                    )}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </nav>
  );
}
