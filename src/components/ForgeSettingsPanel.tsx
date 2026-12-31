import { RotateCw } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { FORGE_SOURCE_LABELS, failureText } from '../lib/forge-model';
import type { ForgeHostStatus } from '../types';
import { SettingsGroup, SettingsPage, SettingsRow } from './settings/SettingsLayout';
import { Badge, Button, Input, SpinnerFrame } from './ui';

const HOST = 'github.com';
const NEW_TOKEN_URL = 'https://github.com/settings/personal-access-tokens/new';

/** The bridge opens links for the main window only; the settings window hands them on itself. */
async function openPage(url: string) {
  // `openLink` also opens local paths.
  if (!/^https?:\/\//i.test(url)) return;
  const opened = await window.vibeMeet.shellPty.openLink?.({ target: url, system: true }).catch(() => null);
  if (!opened?.ok) window.open(url);
}

export function ForgeSettingsPanel() {
  const api = window.vibeMeet.forge;
  const [status, setStatus] = useState<ForgeHostStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState<'save' | 'delete' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const latest = useRef(0);

  const check = useCallback(async () => {
    if (!api) return;
    const id = ++latest.current;
    setChecking(true);
    const reply = await api.hostStatus({ host: HOST }).catch(() => null);
    if (id !== latest.current) return;
    setChecking(false);
    if (reply?.ok) setStatus(reply.value);
    else setError(reply ? failureText(reply.failure) : '读取登录状态失败');
  }, [api]);

  useEffect(() => {
    void check();
    const off = api?.onCredentialsChanged(() => void check());
    return () => { latest.current += 1; off?.(); };
  }, [api, check]);

  const change = async (kind: 'save' | 'delete', work: () => Promise<{ ok: true } | { ok: false; failure: Parameters<typeof failureText>[0] }>, done: string) => {
    setBusy(kind);
    setError(null);
    setNotice(null);
    try {
      const reply = await work();
      if (!reply.ok) return setError(failureText(reply.failure));
      setToken('');
      setNotice(done);
    } catch {
      setError(kind === 'save' ? '保存 Token 失败' : '删除 Token 失败');
    } finally {
      setBusy(null);
    }
  };
  const save = (event: FormEvent) => {
    event.preventDefault();
    if (api && token.trim() && !busy) void change('save', () => api.saveToken({ host: HOST, token }), 'Token 已验证并加密保存');
  };

  const account = status?.account;
  const failure = status?.failure;
  return (
    <SettingsPage
      title="代码托管"
      description="连接 GitHub 后，可以在「代码审查」中浏览 PR，并在 Git 面板查看当前分支的 PR。目前只支持 github.com。"
      actions={(
        <Button variant="outline" size="sm" disabled={checking || !api} onClick={() => { setError(null); setNotice(null); void check(); }}>
          <SpinnerFrame spinning={checking}><RotateCw size={13} aria-hidden="true" /></SpinnerFrame>
          重新检测
        </Button>
      )}
    >
      <SettingsGroup title="GitHub">
        <SettingsRow
          settingId="forge-account"
          title={(
            <>
              {account ? account.login : '登录状态'}
              {account ? <Badge tone="success">已连接</Badge>
                : failure ? <Badge tone="warning">需要处理</Badge>
                  : status && <Badge>未登录</Badge>}
            </>
          )}
          description={status?.source ? `使用${FORGE_SOURCE_LABELS[status.source]}`
            : status ? '在终端运行 gh auth login，或在下方填写 Token。' : '正在检测…'}
          error={failure ? failureText(failure) : null}
        >
          {failure?.url && <Button variant="outline" size="sm" onClick={() => void openPage(failure.url!)}>去授权</Button>}
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup
        title="访问 Token"
        settingId="forge-token"
        description="已用 gh 登录时不需要填写。填写后优先使用这个 Token。"
        footer={(
          <>
            细粒度 Token 需要目标仓库的 Pull requests、Checks、Commit statuses 和 Contents 读取权限。
            {' '}<button type="button" className="settings-inline-link" onClick={() => void openPage(NEW_TOKEN_URL)}>在 GitHub 创建 Token</button>
          </>
        )}
      >
        <form onSubmit={save}>
          <SettingsRow title="Token" htmlFor="forge-token-input" error={error}>
            {status?.saved && (
              <Button
                type="button" variant="ghost" size="sm" disabled={Boolean(busy)}
                onClick={() => { if (api) void change('delete', () => api.deleteToken({ host: HOST }), 'Token 已删除'); }}
              >
                删除
              </Button>
            )}
            <Input
              id="forge-token-input"
              className="settings-field"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={token}
              placeholder={status?.saved ? '已保存，输入以替换' : '未设置'}
              onChange={(event) => { setToken(event.target.value); setError(null); setNotice(null); }}
            />
          </SettingsRow>
          <div className="settings-card-foot">
            <span role="status">{notice ?? '保存前会向 GitHub 验证，并使用系统加密存储。'}</span>
            <Button type="submit" size="sm" disabled={!token.trim() || Boolean(busy)}>{busy === 'save' ? '正在验证…' : '验证并保存'}</Button>
          </div>
        </form>
      </SettingsGroup>
    </SettingsPage>
  );
}
