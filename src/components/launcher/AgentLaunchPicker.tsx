// AgentLaunchPicker — one row per agent with search, arrow-key navigation, a terminal launch
// action and "set as default". Interaction model and row density adapted from Orca
// src/renderer/src/components/agent/AgentLaunchPicker.tsx and launch-menu/*
// (MIT, Copyright (c) 2026 Lovecast Inc.; see THIRD_PARTY_NOTICES.md).

import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import { RotateCw, Search, Star, SquareTerminal } from 'lucide-react';
import {
  canLaunchAgent,
  filterLauncherAgents,
  isCliEnabled,
  launcherAgents,
  launcherCatalog,
  launcherPrefs,
  launchUnavailableReason,
  resolveDefaultAgent,
  type LauncherAgent,
  type LauncherMode,
} from '../../lib/launcher-catalog';
import { TerminalProfileIcon } from '../TerminalProfileIcon';
import { Badge, Tooltip, TooltipContent, TooltipTrigger, cx, isMacPlatform, SpinnerFrame } from '../ui';

export interface AgentLaunchPickerProps {
  mode: LauncherMode;
  /** Selected row in form use; omit for a pure launch list. */
  value?: string | null;
  /** Primary action on a row (click or Enter). */
  onSelect: (agent: LauncherAgent) => void;
  /**
   * Mod+Enter on the highlighted row: picks it and confirms the surrounding form. Without it the
   * key bubbles up untouched.
   */
  onCommit?: (agent: LauncherAgent) => void;
  /** Trailing terminal action; shown only for agents that have a CLI binary. */
  onLaunchTerminal?: (agent: LauncherAgent) => void;
  /** Only native desktop conversations can be picked (e.g. switching an empty conversation). */
  desktopOnly?: boolean;
  /** Built-in search field; pass `query` to drive filtering from outside instead. */
  showSearch?: boolean;
  query?: string;
  autoFocus?: boolean;
  /** Ids hidden from the list (e.g. the current agent when switching). */
  exclude?: readonly string[];
  ariaLabel?: string;
  className?: string;
  /** Lets an outer search field drive the list with arrow keys / Enter. */
  keyboardRef?: React.MutableRefObject<((event: KeyboardEvent) => boolean) | null>;
}

function capabilityBadge(agent: LauncherAgent, mode: LauncherMode) {
  if (!agent.installed) return <Badge tone="neutral" outline>未安装</Badge>;
  if (mode === 'orchestrator') return agent.desktop ? null : <Badge tone="neutral" outline>仅终端</Badge>;
  if (!agent.desktop) return <Badge tone="neutral">仅终端</Badge>;
  return agent.orchestration ? <Badge tone="accent">支持编排</Badge> : <Badge tone="neutral">仅单聊</Badge>;
}

export function AgentLaunchPicker({
  mode,
  value,
  onSelect,
  onCommit,
  onLaunchTerminal,
  desktopOnly = false,
  showSearch = true,
  query: outerQuery,
  autoFocus = false,
  exclude,
  ariaLabel,
  className,
  keyboardRef,
}: AgentLaunchPickerProps) {
  const catalog = useSyncExternalStore(launcherCatalog.subscribe, launcherCatalog.getSnapshot);
  const prefs = useSyncExternalStore(launcherPrefs.subscribe, launcherPrefs.getSnapshot);
  const [ownQuery, setOwnQuery] = useState('');
  const query = outerQuery ?? ownQuery;
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    launcherCatalog.warm();
    void launcherCatalog.refresh();
  }, []);

  const agents = useMemo(
    () =>
      filterLauncherAgents(launcherAgents(catalog, mode), query).filter(
        (agent) => !exclude?.includes(agent.id) && isCliEnabled(agent.id, prefs),
      ),
    [catalog, mode, query, exclude, prefs],
  );
  const launchable = (agent: LauncherAgent) => (desktopOnly ? agent.desktop : canLaunchAgent(agent, mode));
  const preferred = mode === 'orchestrator' ? prefs.defaultOrchestratorCli : prefs.defaultSessionCli;
  const defaultId = resolveDefaultAgent(preferred, launcherAgents(catalog, mode).filter((agent) => isCliEnabled(agent.id, prefs)), mode);

  const [activeId, setActiveId] = useState<string | null>(null);
  const enabled = agents.filter(launchable);
  const active = enabled.find((agent) => agent.id === activeId)
    ?? enabled.find((agent) => agent.id === value)
    ?? enabled[0];

  const primary = (agent: LauncherAgent) => {
    if (!launchable(agent)) return;
    if (mode === 'session' && !desktopOnly && !agent.desktop && agent.terminal && onLaunchTerminal) onLaunchTerminal(agent);
    else onSelect(agent);
  };

  const handleKey = (event: KeyboardEvent): boolean => {
    if (event.nativeEvent.isComposing) return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!enabled.length) return true;
      const index = active ? enabled.indexOf(active) : -1;
      const next = enabled[(index + (event.key === 'ArrowDown' ? 1 : -1) + enabled.length) % enabled.length];
      setActiveId(next.id);
      listRef.current?.querySelector<HTMLElement>(`[data-agent-id="${next.id}"]`)?.scrollIntoView({ block: 'nearest' });
      event.preventDefault();
      return true;
    }
    if (event.key === 'Enter' && (isMacPlatform() ? event.metaKey : event.ctrlKey)) {
      // The highlight may not be committed yet; confirming must use it, not the previous pick.
      if (!onCommit || !active || !launchable(active)) return false;
      event.preventDefault();
      event.stopPropagation();
      onCommit(active);
      return true;
    }
    if (event.key === 'Enter' && active && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      primary(active);
      return true;
    }
    return false;
  };
  if (keyboardRef) keyboardRef.current = handleKey;

  const setDefault = (agent: LauncherAgent) => {
    if (mode === 'orchestrator') launcherPrefs.update({ defaultOrchestratorCli: agent.id });
    else launcherPrefs.update({ defaultSessionCli: agent.id });
  };

  const optionId = (agent: LauncherAgent) => `${listId}-${agent.id}`;

  return (
    <div className={cx('alp', className)}>
      {showSearch && outerQuery === undefined && (
        <label className="alp-search">
          <Search size={14} aria-hidden="true" />
          <input
            ref={inputRef}
            autoFocus={autoFocus}
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={active ? optionId(active) : undefined}
            aria-label="搜索 Agent"
            placeholder="搜索 Agent…"
            value={ownQuery}
            onChange={(event) => {
              setOwnQuery(event.target.value);
              setActiveId(null);
            }}
            onKeyDown={(event) => { handleKey(event); }}
          />
        </label>
      )}
      <div
        ref={listRef}
        id={listId}
        role="listbox"
        aria-label={ariaLabel ?? (mode === 'orchestrator' ? '选择编排 Agent' : '选择 Agent')}
        tabIndex={showSearch && outerQuery === undefined ? -1 : 0}
        aria-activedescendant={!showSearch && active ? optionId(active) : undefined}
        className="alp-list"
        onKeyDown={(event) => { if (event.target === event.currentTarget) handleKey(event); }}
      >
        {!catalog.loaded && !agents.length && <div className="alp-hint" role="status">正在检测本机 Agent…</div>}
        {catalog.loaded && !agents.length && <div className="alp-hint">{query ? '没有匹配的 Agent' : '未检测到可用的 Agent'}</div>}
        {agents.map((agent) => {
          const can = launchable(agent);
          const selected = value === agent.id;
          const isDefault = defaultId === agent.id && can;
          const showTerminal = Boolean(onLaunchTerminal && !desktopOnly && agent.terminal && agent.desktop);
          const unavailable = can ? null : launchUnavailableReason(agent, mode, desktopOnly);
          return (
            <div
              key={agent.id}
              id={optionId(agent)}
              data-agent-id={agent.id}
              role="option"
              aria-selected={selected}
              aria-disabled={!can || undefined}
              data-active={active?.id === agent.id || undefined}
              className="alp-row"
              title={unavailable ?? undefined}
              onMouseMove={() => { if (can && activeId !== agent.id) setActiveId(agent.id); }}
            >
              <button
                type="button"
                tabIndex={-1}
                className="alp-row-main"
                disabled={!can}
                onClick={() => primary(agent)}
              >
                <TerminalProfileIcon id={agent.id} size={16} />
                <span className="alp-row-label">{agent.label}</span>
                {capabilityBadge(agent, mode)}
                {!can && agent.installed && mode === 'orchestrator' && <Badge tone="neutral" outline>不可编排</Badge>}
              </button>
              {showTerminal && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      tabIndex={-1}
                      className="alp-row-action"
                      aria-label={`在终端中打开 ${agent.label} CLI`}
                      onClick={() => onLaunchTerminal?.(agent)}
                    >
                      <SquareTerminal size={14} aria-hidden="true" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>以终端 CLI 打开</TooltipContent>
                </Tooltip>
              )}
              {can && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      tabIndex={-1}
                      className="alp-row-action alp-row-star"
                      data-default={isDefault || undefined}
                      aria-pressed={isDefault}
                      aria-label={isDefault ? `${agent.label} 是默认 Agent` : `把 ${agent.label} 设为默认`}
                      onClick={() => setDefault(agent)}
                    >
                      <Star size={13} aria-hidden="true" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>{isDefault ? '默认 Agent' : '设为默认'}</TooltipContent>
                </Tooltip>
              )}
            </div>
          );
        })}
      </div>
      <div className="alp-foot">
        {catalog.error ? <span className="alp-foot-error" role="alert">{catalog.error}</span> : <span className="alp-foot-note">未安装的 Agent 安装后重新扫描即可使用</span>}
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              className="alp-row-action"
              aria-label="重新扫描本机 Agent"
              disabled={catalog.refreshing}
              onClick={() => void launcherCatalog.refresh(true)}
            >
              <SpinnerFrame spinning={catalog.refreshing}><RotateCw size={13} aria-hidden="true" /></SpinnerFrame>
            </button>
          </TooltipTrigger>
          <TooltipContent>重新扫描</TooltipContent>
        </Tooltip>
      </div>
    </div>
  );
}
