import { useEffect, useRef, useState } from 'react';
import type { VoiceOperation, VoiceStatus } from '../../electron/asr/windows-model';

export function WindowsSpeech({ room, onSaved, configure }: {
  room?: string; onSaved?: () => void; configure?: () => void;
}) {
  const [status, setStatus] = useState<VoiceStatus>();
  const [choice, select] = useState('local');
  const [pending, setPending] = useState(false);
  const [error, fail] = useState('');
  const [saved, setSaved] = useState(false);
  const request = useRef(0);
  const primary = room ? 'primary' : 'settings-button is-primary';
  const secondary = room ? 'link' : 'settings-link-button';
  const active = status?.engine === 'cloud' ? '讯飞云端' : status?.engine === 'local' ? '本机中文' : '仅文字';

  async function run(op: VoiceOperation) {
    const ticket = ++request.current;
    if (op !== 'status') {
      setPending(true);
      fail('');
      setSaved(false);
    }
    try {
      const result = await window.vibeMeet.voiceInput.windowsSpeech(op, room ?? status?.id);
      if (ticket !== request.current) return;
      if (!result.ok) {
        fail(result.error);
        return;
      }
      setStatus(result.status);
      if (op === 'check') select(result.status.engine === 'cloud' ? 'cloud' : 'local');
      if (op === 'local' || op === 'cloud' || op === 'text') {
        setSaved(true);
        onSaved?.();
      }
    } catch {
      if (ticket === request.current) fail('语音设置未完成，请重新打开后重试。');
    } finally {
      if (ticket === request.current) setPending(false);
    }
  }
  useEffect(() => {
    void run('check');
    return () => { request.current++; };
  }, [room]);
  const checking = status?.phase === 'checking' || status?.phase === 'downloading';
  useEffect(() => {
    if (!checking || pending || error) return;
    const timer = setTimeout(() => void run('status'), 350);
    return () => clearTimeout(timer);
  }, [status, pending, error]);

  if (!status) return error ? <p role="alert">{error}</p> : <p>正在检查本机模型…</p>;
  const ready = status.phase === 'ready';
  const denied = status.demo && choice === 'cloud';
  return (
    <div className="windows-speech" style={{ overflowWrap: 'anywhere', display: 'grid', gap: room ? 0 : 12, justifyItems: room ? 'stretch' : 'start' }}>
      <h3>讨论室语音输入</h3>
      <p>{status.id ? '本室当前使用' + active : '可先准备模型，再进入讨论室启用听写。'}</p>
      <select aria-label="语音识别方式" className={room ? 'field' : 'settings-input'} value={choice}
        disabled={pending} onChange={e => { select(e.target.value); fail(''); setSaved(false); }}>
        <option value="local">本机中文 · 离线听写</option>
        <option value="cloud" disabled={status.demo}>讯飞 · 云端转写</option>
        <option value="text">仅文字</option>
      </select>
      {status.demo && <p>演示房仅可用已就绪的本机模型或文字，不联网下载或使用讯飞。</p>}
      {choice === 'local' && <>
        <p>中文模型约 {(status.total / 1e6).toFixed(1)} MB。仅下载时联网访问 Hugging Face，录音在本机处理，不上传、不保存。</p>
        <p>模型位置<br /><code style={{ fontSize: '0.93em', userSelect: 'text' }}>{status.directory}</code></p>
        <p role="status" style={{ fontWeight: 600 }}>{ready ? '校验通过 · 可离线使用' : status.phase === 'checking' ? '正在校验模型…' :
          status.phase === 'downloading' ? '正在下载 ' + Math.floor(status.received * 100 / status.total) + '%' :
          status.reason || '尚未下载模型，可继续使用文字。'}</p>
        {checking && <progress style={{ width: '100%' }} aria-label="模型下载进度" max={status.total} value={status.received} />}
        {!ready && !status.demo && <div>
          {checking
            ? <button className={secondary} disabled={pending} onClick={() => run('cancel')}>取消下载</button>
            : <button className={primary} disabled={pending} onClick={() => run('download')}>
                {status.phase === 'failed' ? '重试下载' : '下载中文模型'}
              </button>}
        </div>}
        <p>点击麦克风开始录音，再点停止。文字会追加到本室草稿，核对后请手动发送。按 Esc 可取消。</p>
      </>}
      {choice === 'cloud' && !denied && <>
        <p>录音将上传至讯飞，结束后会发送转写内容。请先在语音输入设置中保存讯飞 APPID、API Key 和 API Secret。</p>
        {configure && <button className={secondary} onClick={configure}>配置讯飞</button>}
      </>}
      {status.id && (
        <button className={primary} disabled={pending || denied || (choice === 'local' && !ready)}
          onClick={() => run(choice === 'cloud' ? 'cloud' : choice === 'text' ? 'text' : 'local')}>
          {choice === 'local' ? '启用本机听写' : choice === 'cloud' ? '启用讯飞云端' : '切换到仅文字'}
        </button>
      )}
      {saved && <p role="status">本室设置已保存，当前使用{active}。</p>}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
