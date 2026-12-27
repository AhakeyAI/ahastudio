import { useEffect, useState, useSyncExternalStore } from 'react';
import { launcherCatalog, launcherAgents } from '../../lib/launcher-catalog';
import type { ProviderModels } from '../../types';
import type { RoomState } from './room-model';

export const readOnlyNotice: Record<RoomState['model']['provider'], string> = {
  codex: 'Codex · 只读回合使用操作系统沙箱，每轮断网。',
  claude: 'Claude Code · 只读回合使用 plan 模式，禁用写入、终端、MCP 与联网工具，不提供系统级断网。',
  pi: 'Pi · 只读回合仅开放读取和查找，禁用写入、终端、MCP 与联网工具，不提供系统级断网。主助手默认没有显式联网调研工具。',
  opencode: 'OpenCode · 受限只读、不保证严格离线。plan 模式拒绝工具权限请求，无工具白名单。',
};

export function RoomModelSettings({
  state,
  save,
  manage,
}: {
  state: RoomState;
  save: (value: unknown) => Promise<boolean>;
  manage: () => void;
}) {
  const { model: current, demo } = state;
  const catalog = useSyncExternalStore(launcherCatalog.subscribe, launcherCatalog.getSnapshot);
  const agents = launcherAgents(catalog, 'session');
  const [custom, choose] = useState(current.mode === 'custom');
  const [provider, pick] = useState(current.provider);
  const [model, edit] = useState(current.model ?? '');
  const [effort, reason] = useState(current.effort ?? '');
  const [options, list] = useState<ProviderModels>();
  const [saving, setSaving] = useState(false);
  const driver = current.drivers.find((d) => d.id === provider);
  useEffect(() => {
    if (!demo) launcherCatalog.warm();
  }, [demo]);
  useEffect(() => {
    list(undefined);
    if (!custom || demo || !driver?.installed) return;
    let live = true;
    void window.vibeMeet.agentSessions
      ?.providerModels?.({ provider })
      .then((r) => {
        if (live && r.ok) list(r);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [custom, demo, provider, driver?.installed]);
  const match = options?.models.find((m) => (model ? m.model === model || m.id === model : m.isDefault));
  const levels = match
    ? match.efforts.map((e) => e.value)
    : options?.efforts.length
      ? options.efforts
      : provider === 'pi'
        ? ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
        : ['low', 'medium', 'high'];
  const blocked = state.dock.busy || saving;
  const active = custom ? provider : current.provider;
  return (
    <section className="room-model">
      <h4>模型与 CLI</h4>
      <p>
        {demo
          ? '演示房 · Codex 离线只读'
          : (current.mode === 'global' ? '跟随全局默认' : '本讨论室指定') +
            ' · ' +
            [current.provider, current.model, current.effort].filter(Boolean).join(' · ')}
      </p>
      <p>
        {current.error ? '当前配置' : '当前生效'} · {readOnlyNotice[current.provider]}
      </p>
      {!demo && <p>仅 Codex 支持操作系统级每轮断网。Claude Code 和 Pi 的只读限制由工具白名单执行。</p>}
      {current.error && <p role="alert">{current.error}</p>}
      {!demo && (
        <>
          <select
            aria-label="模型配置"
            disabled={blocked}
            value={custom ? 'custom' : 'global'}
            onChange={(e) => choose(e.target.value === 'custom')}
          >
            <option value="global">跟随全局默认</option>
            <option value="custom">本讨论室指定</option>
          </select>
          {custom && (
            <>
              <select
                aria-label="讨论室 CLI"
                value={provider}
                disabled={blocked}
                onChange={(e) => {
                  pick(e.target.value as typeof provider);
                  edit('');
                  reason('');
                }}
              >
                {current.drivers.map((d) => (
                  <option key={d.id} value={d.id} disabled={!d.installed}>
                    {agents.find((a) => a.id === d.id)?.label ?? d.id}
                    {d.installed ? '' : ' · 未安装或已停用'}
                  </option>
                ))}
              </select>
              <input
                aria-label="模型 ID"
                list="room-model-options"
                value={model}
                disabled={blocked}
                maxLength={128}
                placeholder={
                  provider === 'pi' ? 'provider/model（留空使用默认模型）' : '模型 ID（留空使用默认模型）'
                }
                onChange={(e) => {
                  edit(e.target.value);
                  reason('');
                }}
              />
              <datalist id="room-model-options">
                {(options?.models.length ? options.models.map((m) => m.model) : options?.suggestions)?.map(
                  (id) => (
                    <option key={id} value={id} />
                  ),
                )}
              </datalist>
              {driver?.efforts && (
                <select
                  aria-label="推理档位"
                  value={effort}
                  disabled={blocked}
                  onChange={(e) => reason(e.target.value)}
                >
                  <option value="">默认思考档位</option>
                  {levels.map((level) => (
                    <option value={level} key={level}>
                      {level}
                    </option>
                  ))}
                </select>
              )}
            </>
          )}
          {active !== current.provider && <p>待应用 · {readOnlyNotice[active]}</p>}
          {active === 'opencode' && (
            <p>OpenCode 仅支持只读文本，图片仅传临时路径与文字定位。无思考档位或改向，运行中可排队、停止。</p>
          )}
          {state.dock.busy && <p>请等待当前回复结束后再切换模型</p>}
          <button
            className="link"
            disabled={blocked || (custom && !driver?.installed)}
            onClick={async () => {
              setSaving(true);
              try {
                await save(
                  custom
                    ? {
                        mode: 'custom',
                        cliId: provider,
                        model: model.trim() || null,
                        effort: (driver?.efforts && effort) || null,
                      }
                    : { mode: 'global' },
                );
              } finally {
                setSaving(false);
              }
            }}
          >
            应用模型设置
          </button>
        </>
      )}
      <button className="link" onClick={manage}>
        管理 CLI 与模型
      </button>
    </section>
  );
}
