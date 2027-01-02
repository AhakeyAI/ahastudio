import { useState } from 'react';
import { ChevronDown, RefreshCw } from 'lucide-react';
import { cliRow } from '../../lib/cli-management-model';
import type { LocalToolsState } from '../../lib/local-tools-store';
import type { RoomEngine, roomEngineChoices } from '../../lib/room-onboarding-model';
import { TerminalProfileIcon } from '../TerminalProfileIcon';
import { Button } from '../ui';

const priority = ['codex', 'antigravity', 'claude', 'opencode', 'kimi', 'qoder'];
const limit = 4;
type Candidate = ReturnType<typeof roomEngineChoices>['engines'][number];

type Props = {
  tools: LocalToolsState;
  disabledClis: readonly string[];
  engines: Candidate[];
  selected?: RoomEngine;
  disabled: boolean;
  updating: boolean;
  adjust: boolean;
  select: (id: RoomEngine) => void;
  configure: (id: RoomEngine) => void;
  act: (id: string, kind: 'open' | 'choose' | 'login' | 'check' | 'reset') => void;
};

export function OnboardingEngines({ tools, disabledClis, engines, selected, disabled, updating, adjust, select, configure, act }: Props) {
  const [showAll, setShowAll] = useState(false);
  // Each tools snapshot is in catalog order. Only move the six priority IDs to the front.
  const installed = tools.tools.filter(tool => tool.kind === 'cli')
    .map(tool => cliRow(tool, tools.checks[tool.id], disabledClis))
    .filter(row => row.group === 'ready');
  const rank = (id: string) => {
    const index = priority.indexOf(id);
    return index < 0 ? priority.length : index;
  };
  const ordered = installed.sort((a, b) => rank(a.tool.id) - rank(b.tool.id));
  const remaining = ordered.length - limit;
  const checking = updating || engines.some(engine => engine.checking) || tools.tools.some(tool => {
    if (tool.kind !== 'cli') return false;
    if (tool.problem === 'checking') return true;
    const check = tools.checks[tool.id];
    return check?.programId === tool.programId && check?.version.phase === 'checking';
  });
  const repairs = engines.filter(engine => !installed.some(row => row.tool.id === engine.id));

  const additional = tools.tools.filter(tool => tool.kind === 'cli' && !engines.some(e => e.id === tool.id))
    .map(tool => ({ id: tool.id, name: tool.label, tool, installed: !!tool.path, enabled: !disabledClis.includes(tool.id),
      checking: tool.problem === 'checking' || tools.checks[tool.id]?.version.phase === 'checking', reason: tool.problem === 'not-found' ? null : tool.problemText }));

  function actions({ id, name, tool, installed, enabled, reason, checking }: Candidate | typeof additional[number]) {
    const engine = engines.find(e => e.id === id);
    const login = !!engine || tools.meta?.clis.find(c => c.id === id)?.terminalActions.includes('login');
    const repair = !!tool?.chosenPath;
    const busy = disabled || !!tools.busy[id];
    return (
      <div className="ro-actions">
        <Button size="sm" variant="ghost" disabled={busy} aria-label={name + (repair ? ' 重新选择' : ' 选择程序路径')}
          onClick={() => act(id, 'choose')}>{repair ? '重新选择' : '选择路径'}</Button>
        {repair ? (
          <Button size="sm" variant="outline" disabled={busy} aria-label={name + ' 恢复自动查找'}
            onClick={() => act(id, 'reset')}>恢复自动查找</Button>
        ) : null}
        {installed && enabled ? (
          <Button size="sm" variant="outline" disabled={busy || !!tools.terminals[id]}
            aria-label={name + (login ? ' 终端登录' : ' 打开终端')} onClick={() => act(id, login ? 'login' : 'open')}>
            {login ? '终端登录' : '打开终端'}</Button>
        ) : engine ? (
          <Button size="sm" variant="outline" disabled={busy} aria-label={name + ' 安装与设置'}
            onClick={() => configure(engine.id)}>{installed ? '前往设置' : '安装与设置'}</Button>
        ) : null}
        <Button size="sm" variant="ghost" disabled={busy || checking} aria-label={name + ' 复检'}
          onClick={() => act(id, 'check')}><RefreshCw size={12} />复检</Button>
      </div>
    );
  }

  return (
    <>
      {checking && <p className="ro-status" role="status">正在检测本机引擎与登录状态…</p>}
      {!checking && !tools.error && !engines.some(engine => engine.manual) && (
        <p className="ro-help" role="status">{ordered.length ? '已检测到引擎，但暂无可选的讨论室引擎。' : '未检测到引擎。'}
          可安装或选择程序，登录后复检，也可稍后再说。</p>
      )}
      {ordered.length > 0 && (
        <div className="ro-engines" role="group" aria-label="已安装的引擎">
          {(showAll ? ordered : ordered.slice(0, limit)).map(({ tool, auth }) => {
            const { id, label } = tool;
            const engine = engines.find(choice => choice.id === id);
            const enabled = !disabledClis.includes(id);
            const path = tool.chosenPath || tool.path;
            const scope = engine ? id !== 'codex'
              ? '可保留默认偏好，收件账号尚未核实，讨论室暂不可直聊。'
              : !engine.manual ? '暂不可设为讨论室默认。' : '可设为讨论室默认，发送前核对账号与权限。'
              : id === 'antigravity' || id === 'grok' ? '支持工作台桌面对话与编排，缺少只读保障，无法设为讨论室默认。'
              : '仅支持终端，无法设为讨论室默认。';
            const login = auth.state === 'unsupported' ? '不支持登录检测' : '登录状态 · ' + auth.label;
            const info = (
              <>
                <TerminalProfileIcon id={id} size={20} />
                <span className="ro-info">
                  <b>{label}</b>
                  <span className="ro-detected">已检出本机路径 · {tool.source === 'chosen' ? '手选' : '自动'}</span>
                  <br />
                  <span className={engine?.ready ? 'ro-ok' : 'ro-state'}>
                    {engine?.enabled ? engine.ready ? <>已就绪 · <span>{engine.status}</span></> : engine.status
                      : login}
                  </span>
                  <span className="ro-enabled" data-enabled={enabled}>{enabled ? '已启用' : '已停用'}</span>
                  <span className="ro-scope">{scope}</span>
                  {adjust && path && <small title={path}><bdi dir="ltr">{path}</bdi></small>}
                </span>
              </>
            );
            return (
              <div key={id} className="ro-engine" data-engine={id} data-active={selected === id}>
                {engine ? (
                  <label>
                    <input type="radio" name="ro-engine" aria-label={label} checked={selected === id}
                      disabled={disabled || !!tools.busy[id] || !engine.manual} onChange={() => select(engine.id)} />
                    {info}
                  </label>
                ) : <div className="ro-other">{info}</div>}
                {adjust && actions(engine ?? additional.find(e => e.id === id)!)}
              </div>
            );
          })}
          {remaining > 0 && (
            <Button className="ro-more" variant="ghost" size="sm" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>
              {showAll ? '收起' : '展开其余 ' + remaining + ' 款'} <ChevronDown size={14} />
            </Button>
          )}
        </div>
      )}
      {adjust && additional.some(e => !e.installed) && (
        <details className="ro-extra-repairs">
          <summary>选择或修复其他本机程序</summary>
          {additional.filter(e => !e.installed).map(e => (
            <div key={e.id} className="ro-repair" data-repair={e.id}>
              <div className="ro-info"><b>{e.name}</b>{(!checking || e.reason) && <span className="ro-state">{e.reason || '未检测到'}</span>}
                {(e.tool.chosenPath || e.tool.attemptedPath) && <small><bdi dir="ltr">{e.tool.chosenPath || e.tool.attemptedPath}</bdi></small>}
              </div>
              {actions(e)}
            </div>
          ))}
        </details>
      )}
      {adjust && repairs.length > 0 && (
        <details className="ro-repairs" open={!ordered.length || repairs.some(engine => !!engine.reason)}>
          <summary>安装或修复讨论室引擎</summary>
          {repairs.map(engine => (
            <div key={engine.id} className="ro-repair" data-repair={engine.id}>
              <div className="ro-info">
                <b>{engine.name}</b>
                {(!checking || engine.reason || engine.checking) && <span className="ro-state">{engine.checking ? '正在检测…' : engine.reason ? '程序异常' : '未检测到'}</span>}
                {!engine.enabled && <span className="ro-enabled" data-enabled="false">已停用</span>}
                {engine.reason && <span className="ro-problem">{engine.reason}</span>}
                {engine.tool?.chosenPath && <small title={engine.tool.chosenPath}><bdi dir="ltr">{engine.tool.chosenPath}</bdi></small>}
              </div>
              {actions(engine)}
            </div>
          ))}
        </details>
      )}
    </>
  );
}
