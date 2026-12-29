import { ArrowRight, CircleAlert, ExternalLink, GitPullRequest, RotateCw, Sparkles } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createLabel, initialBody, outcomeProblem, planProblem, planSummary } from '../../lib/create-pr-model';
import { failureText, solvedInSettings } from '../../lib/forge-model';
import { launcherAgents, launcherCatalog } from '../../lib/launcher-catalog';
import type { ForgeCreatedPullRequest, ForgeCreatePlan, ForgeFailure, ForgeReply } from '../../types';
import {
  Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Input, LoadingSpinner, Select, SpinnerFrame, Switch,
} from '../ui';
import { openWebPage } from './ForgeMarkdown';
import '../agent-model-settings.css';
import './create-pr.css';

type Cli = 'codex' | 'claude';
interface Choice { remote?: string; base?: { repo: string; branch?: string } }
interface Text { title: string; body: string; template: string }

const LOST: ForgeFailure = { code: 'bad_response', message: '没有收到应用的回复' };
const ask = <T,>(call: Promise<ForgeReply<T>>): Promise<ForgeReply<T>> => call.catch(() => ({ ok: false as const, failure: LOST }));

export function CreatePrDialog({ cwd, onCreated, onClose }: { cwd: string; onCreated: () => void; onClose: () => void }) {
  const api = window.vibeMeet.forge!;
  const [plan, setPlan] = useState<ForgeCreatePlan | null>(null);
  const [failure, setFailure] = useState<ForgeFailure | null>(null);
  const [loading, setLoading] = useState(true);
  const [choice, setChoice] = useState<Choice>({});
  const [baseText, setBaseText] = useState('');
  const [text, setText] = useState<Text>({ title: '', body: '', template: '' });
  const [previous, setPrevious] = useState<Text | null>(null);
  const [draft, setDraft] = useState(false);
  const [busy, setBusy] = useState<'create' | 'draft' | null>(null);
  const [problem, setProblem] = useState<{ text: string; settings: boolean } | null>(null);
  const [unknown, setUnknown] = useState(false);
  const [checked, setChecked] = useState(false);
  const [result, setResult] = useState<{ pullRequest: ForgeCreatedPullRequest; created: boolean; warning?: string } | null>(null);
  const edited = useRef(false);
  const latest = useRef(0);
  const drafting = useRef<string | null>(null);
  const footer = useRef<HTMLDivElement>(null);

  const catalog = useSyncExternalStore(launcherCatalog.subscribe, launcherCatalog.getSnapshot);
  const installed = (id: Cli) => launcherAgents(catalog, 'session').some((agent) => agent.id === id && agent.installed);
  const [cliChoice, setCli] = useState<Cli | null>(null);
  const cli = cliChoice ?? (!installed('codex') && installed('claude') ? 'claude' : 'codex');

  const load = useCallback(async (next: Choice) => {
    const id = ++latest.current;
    setChoice(next);
    setLoading(true);
    const reply = await ask(api.createPlan({ cwd, ...next }));
    if (id !== latest.current) return null;
    setLoading(false);
    if (!reply.ok) {
      setFailure(reply.failure);
      return null;
    }
    const { value } = reply;
    setFailure(null);
    setPlan(value);
    setBaseText(value.base.branch);
    if (value.existing) setResult({ pullRequest: value.existing, created: false });
    if (!edited.current) setText({ title: value.title, ...initialBody(value) });
    return value;
  }, [api, cwd]);

  useEffect(() => {
    launcherCatalog.warm();
    void load({});
    return () => {
      latest.current += 1;
      if (drafting.current) void api.cancelDraft({ requestId: drafting.current });
    };
  }, [api, load]);

  // In a small window the message and the button to go on would stay below the visible part.
  useEffect(() => {
    if (problem || checked) footer.current?.scrollIntoView({ block: 'end' });
  }, [problem, checked]);

  const reload = () => load(plan ? { remote: choice.remote, base: plan.base } : choice);
  const edit = (change: Partial<Text>) => {
    edited.current = true;
    setPrevious(null);
    setText((current) => ({ ...current, ...change }));
  };
  /** Replaces what is in the fields; what the person wrote can be brought back. */
  const replace = (next: Text) => {
    setPrevious(edited.current ? text : null);
    edited.current = true;
    setText(next);
  };
  const pickBase = () => {
    const branch = baseText.trim();
    if (!plan || !branch) return setBaseText(plan?.base.branch ?? '');
    if (branch !== plan.base.branch || failure) void load({ ...choice, base: { repo: plan.base.repo, branch } });
  };
  const showProblem = (message: string, cause?: ForgeFailure) => setProblem({ text: message, settings: !!cause && solvedInSettings(cause) });

  const propose = async () => {
    if (!plan?.forkPoint) return;
    const requestId = crypto.randomUUID();
    drafting.current = requestId;
    setBusy('draft');
    setProblem(null);
    const reply = await ask(api.draftPullRequest({
      cwd, identity: plan.identity, forkPoint: plan.forkPoint, template: plan.templates[Number(text.template || -1)]?.body ?? '', cli, requestId,
    }));
    drafting.current = null;
    setBusy(null);
    if (reply.ok) replace({ ...text, ...reply.value });
    else if (reply.failure.code !== 'cancelled') showProblem(reply.failure.message);
  };

  const create = async () => {
    if (!plan) return;
    setBusy('create');
    setProblem(null);
    setChecked(false);
    const reply = await ask(api.createPullRequest({
      cwd, identity: plan.identity, stamp: plan.stamp, remote: plan.remote, head: { repo: plan.head.repo, branch: plan.head.branch }, base: plan.base,
      title: text.title.trim(), body: text.body, draft,
    }));
    setBusy(null);
    if (!reply.ok) {
      // Without any answer nobody knows how far it got.
      if (reply.failure === LOST) setUnknown(true);
      return showProblem(reply.failure === LOST ? '结果未知：没有收到创建结果，请先重新核对，不要重复创建。' : failureText(reply.failure), reply.failure);
    }
    const outcome = reply.value;
    if (outcome.kind === 'created' || outcome.kind === 'existing') {
      setResult({ pullRequest: outcome.pullRequest, created: outcome.kind === 'created', warning: outcome.warning });
      return onCreated();
    }
    const cause = 'failure' in outcome ? outcome.failure : undefined;
    showProblem(outcomeProblem(outcome, cause ? failureText(cause) : '')!, cause);
    if (outcome.kind === 'unknown') setUnknown(true);
    else void reload();
  };

  const verify = async () => {
    const found = await reload();
    if (!found) return;
    setUnknown(false);
    setProblem(null);
    if (found.existing) onCreated();
    else setChecked(true);
  };

  if (result) {
    const { pullRequest: pr } = result;
    return (
      <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
        <DialogContent className="ams-dialog">
          <DialogHeader>
            <DialogTitle>{result.created ? 'PR 已创建' : '这个分支已经有 PR'}</DialogTitle>
            <DialogDescription>{result.created ? '后续推送到这个分支的提交会自动加入 PR。' : '没有重复创建。推送到这个分支的提交会自动加入 PR。'}</DialogDescription>
          </DialogHeader>
          <div className="ams-form">
            <p className="ams-hint cpr-result"><GitPullRequest size={15} aria-hidden="true" /><span>{pr.repo}#{pr.number} {pr.title}{pr.draft && '（草稿）'}</span></p>
            {result.warning && <div className="ams-warning"><CircleAlert size={13} aria-hidden="true" /><p>提交已经在 GitHub 上，但推送过程有提示：{result.warning}</p></div>}
          </div>
          <DialogFooter>
            <Button variant="secondary" onClick={onClose}>关闭</Button>
            <Button onClick={() => openWebPage(pr.url)}><ExternalLink size={13} aria-hidden="true" />在 GitHub 打开</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }

  const blocked = plan && planProblem(plan);
  const locked = busy !== null || unknown;
  const settled = !!plan && !loading && !failure && baseText.trim() === plan.base.branch;
  const settings = <Button variant="outline" size="sm" onClick={() => void window.vibeMeet.settingsWindow.open('forge')}>打开设置</Button>;
  return (
    <Dialog open onOpenChange={(open) => { if (!open && busy !== 'create') onClose(); }}>
      <DialogContent size="lg" busy={busy === 'create'} className="ams-dialog">
        <DialogHeader>
          <DialogTitle>创建 PR</DialogTitle>
          <DialogDescription>确认内容后才会推送分支并在 GitHub 上创建 PR。</DialogDescription>
        </DialogHeader>
        <div className="ams-form">
          {plan && (
            <>
              <div className="cpr-route" role="group" aria-label="来源和目标">
                <code>{plan.head.repo}:{plan.head.branch}</code>
                <ArrowRight size={13} aria-label="合入" />
                {plan.baseRepos.length > 1 ? (
                  <Select
                    size="sm" aria-label="目标仓库" disabled={locked} value={plan.base.repo} options={plan.baseRepos.map((repo) => ({ value: repo, label: repo }))}
                    onValueChange={(repo) => void load({ ...choice, base: { repo } })}
                  />
                ) : <code>{plan.base.repo}</code>}
                <Input
                  size="sm" aria-label="目标分支" list="cpr-branches" disabled={locked} value={baseText} maxLength={256}
                  onChange={(event) => setBaseText(event.target.value)} onBlur={pickBase}
                  onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) pickBase(); }}
                />
                <datalist id="cpr-branches">{plan.branches.map((name) => <option key={name} value={name} />)}</datalist>
              </div>
              {plan.remotes.length > 1 && (
                <label className="ams-field">
                  <span>推送到远程</span>
                  <Select
                    size="sm" aria-label="推送到远程" disabled={locked} value={plan.remote} options={plan.remotes.map((name) => ({ value: name, label: name }))}
                    onValueChange={(remote) => void load({ remote })}
                  />
                </label>
              )}
              <div className="cpr-facts">
                <p className="ams-hint">{planSummary(plan)}</p>
                <Button variant="ghost" size="icon" title="重新检查" aria-label="重新检查" disabled={locked || loading} onClick={() => { setProblem(null); void reload(); }}>
                  <SpinnerFrame spinning={loading}><RotateCw size={13} aria-hidden="true" /></SpinnerFrame>
                </Button>
              </div>
              {plan.uncommitted > 0 && (
                <div className="ams-warning"><CircleAlert size={13} aria-hidden="true" /><p>有 {plan.uncommitted} 个文件的改动还没提交，不会包含在这个 PR 里。</p></div>
              )}
              {blocked && <p className="ams-error" role="status">{blocked}</p>}
            </>
          )}
          {!plan && loading && <p className="ams-hint"><LoadingSpinner size={12} /> 正在检查分支和已有的 PR…</p>}
          {failure && (
            <div className="cpr-problem">
              <p className="ams-error" role="alert">{failureText(failure)}</p>
              {failure.url && <Button size="sm" onClick={() => openWebPage(failure.url)}>去授权</Button>}
              {solvedInSettings(failure) && settings}
              {!plan && <Button variant="outline" size="sm" disabled={loading} onClick={() => void reload()}>重试</Button>}
            </div>
          )}
          {plan && (
            <>
              <label className="ams-field">
                <span>标题</span>
                <Input disabled={locked} maxLength={256} value={text.title} placeholder="这个 PR 做了什么" onChange={(event) => edit({ title: event.target.value })} />
              </label>
              <label className="ams-field">
                <span>说明（Markdown，可以留空）</span>
                <textarea
                  className="aha-ui-input ams-textarea cpr-body" rows={10} disabled={locked} maxLength={65_536} value={text.body}
                  onChange={(event) => edit({ body: event.target.value })}
                />
              </label>
              <div className="cpr-tools">
                {plan.templates.length > 0 && (
                  <Select
                    size="sm" aria-label="PR 模板" disabled={locked} value={text.template}
                    options={[{ value: '', label: '不使用模板' }, ...plan.templates.map((item, index) => ({ value: String(index), label: item.name }))]}
                    onValueChange={(template) => replace({ ...text, template, body: template ? plan.templates[Number(template)].body : '' })}
                  />
                )}
                <Select
                  size="sm" aria-label="起草使用的 CLI" disabled={locked} value={cli} onValueChange={(value) => setCli(value as Cli)}
                  options={[{ value: 'codex', label: 'Codex' }, { value: 'claude', label: 'Claude Code' }]}
                />
                {busy === 'draft'
                  ? <Button variant="outline" size="sm" onClick={() => { if (drafting.current) void api.cancelDraft({ requestId: drafting.current }); }}><LoadingSpinner size={12} />取消起草</Button>
                  : (
                    <Button
                      variant="outline" size="sm" disabled={locked || !settled || !plan.forkPoint || !plan.commits || !installed(cli)}
                      title={installed(cli) ? '使用所选 CLI 的模型额度，仅发送脱敏后的提交记录、差异和模板' : '没有找到所选 CLI，可以自己填写'}
                      onClick={() => void propose()}
                    ><Sparkles size={13} aria-hidden="true" />AI 起草</Button>
                  )}
                {previous && <Button variant="ghost" size="sm" disabled={locked} onClick={() => { setText(previous); setPrevious(null); }}>恢复之前的内容</Button>}
              </div>
            </>
          )}
          {checked && <p className="ams-hint" role="status">已核对：GitHub 上没有这个 PR，可以重新创建。</p>}
          {problem && <div className="cpr-problem"><p className="ams-error" role="alert">{problem.text}</p>{problem.settings && settings}</div>}
          <div ref={footer} className="cpr-end" aria-hidden="true" />
        </div>
        <DialogFooter>
          <label className="cpr-check"><Switch size="sm" checked={draft} disabled={locked} aria-label="创建为草稿" onCheckedChange={setDraft} />创建为草稿</label>
          <Button variant="secondary" disabled={busy === 'create'} onClick={onClose}>{unknown ? '关闭' : '取消'}</Button>
          {unknown
            ? <Button disabled={loading} onClick={() => void verify()}>{loading && <LoadingSpinner size={12} />}重新核对</Button>
            : (
              <Button disabled={locked || !settled || !!blocked || !text.title.trim()} onClick={() => void create()}>
                {busy === 'create' && <LoadingSpinner size={12} />}{createLabel(plan, draft)}
              </Button>
            )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
