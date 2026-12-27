import { stageOverlayCoordinator } from '../../lib/artifacts/stage-overlay-coordinator';
import { useState, useEffect, useRef, useLayoutEffect } from 'react';
import { RoomModelSettings } from './RoomModelSettings';
import { RoomMarkdown } from './RoomMarkdown';
import { RoomIcon } from './RoomIcon';
import { portrait, audioEnvelope, recorder } from './room-media';
import { roomError, type RoomState, type Member, type Job } from './room-model';
import './room-sidebar.css';

const api = window.vibeMeet.artifacts;
const mac = window.vibeMeet.windowControls?.platform === 'darwin';
const arrow = (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="M12 20V4m-7 7 7-7 7 7" />
  </svg>
);
function Avatar({ member }: { member?: Member }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    ref.current?.replaceChildren(portrait(member?.handle ?? 'main'));
  }, [member?.handle]);
  return <span ref={ref} />;
}
type Send = (op: string, value?: unknown, preserveError?: boolean) => Promise<boolean>;
export function RoomSidebar({
  id,
  visible,
  ready,
  close,
  settings,
  move,
}: {
  id: string;
  visible: boolean;
  ready: boolean;
  close: () => void;
  settings: (section: 'voice-input' | 'cli-agents', toolId?: string) => void;
  move?: () => void;
}) {
  const [state, set] = useState<RoomState>();
  const [drawer, open] = useState('');
  const [error, fail] = useState<string | { message: string; engineIssue: NonNullable<Job['engineIssue']> }>('');
  const [text, edit] = useState('');
  const [draft, retain] = useState('');
  const [name, rename] = useState('');
  const [role, describe] = useState('');
  const [engine, select] = useState(mac ? 'local' : 'cloud');
  const [image, preview] = useState('');
  const [intent, mode] = useState<{ job: Job; op: string }>();
  const picker = useRef<HTMLInputElement>(null);
  const [files, attach] = useState<{ name: string; bytes: Uint8Array; image?: string }[]>([]);
  type Pending = { text: string; files: typeof files; intent: typeof intent; target?: string };
  const [recoveries, recover] = useState<Pending[]>([]);
  const sending = useRef(false);
  const sequence = useRef(0);
  const uploading = useRef(false);
  async function addFiles(list: FileList) {
    if (uploading.current) return;
    uploading.current = true;
    try {
      if (files.length + list.length > 4) throw Error('每轮最多添加 4 个附件');
      const next = [...files];
      for (const f of Array.from(list)) {
        if (f.size > 5242880) throw Error('单个附件不能超过 5 MB');
        const bytes = new Uint8Array(await f.arrayBuffer());
        const image = /\.(png|jpe?g|webp)$/i.test(f.name)
          ? await new Promise<string>((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(String(reader.result));
              reader.onerror = reject;
              reader.readAsDataURL(
                new Blob([bytes], {
                  type: 'image/' + f.name.split('.').pop()!.toLowerCase().replace(/^jpg$/, 'jpeg'),
                }),
              );
            })
          : undefined;
        next.push({ name: f.name, bytes, image });
      }
      if (await send('materials', { files: next.map(({ name, bytes }) => ({ name, bytes })) })) {
        sequence.current++;
        attach(next);
      }
    } catch (e) {
      fail(roomError(e));
    } finally {
      uploading.current = false;
    }
  }
  const q = useRef<HTMLTextAreaElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const canvas = useRef<HTMLCanvasElement>(null);
  const level = useRef<ReturnType<typeof audioEnvelope>>();
  const send: Send = async (op, value, preserveError) => {
    const background = op === 'pcm' || op === 'blur' || preserveError;
    if (!background) fail('');
    try {
      const r = await api.roomAction(
        value === undefined ? { instanceId: id, op } : { instanceId: id, op, value },
      );
      if (!r.ok) {
        if (!background && r.engineIssue) {
          fail({ message: roomError(r.error), engineIssue: r.engineIssue });
          return false;
        }
        throw Error(r.error);
      }
      return true;
    } catch (e) {
      if (!background) fail(roomError(e));
      return false;
    }
  };
  useEffect(() => {
    let release: (() => void) | undefined;
    const audio = recorder(send);
    let audioActive = false;
    const blur = () => {
      if (!audioActive) return;
      audioActive = false;
      audio.stop();
      void send('blur');
    };
    window.addEventListener('blur', blur);
    const off = api.onRoom(({ instanceId, state: s }) => {
      if (instanceId !== id) return;
      if (s.confirming === true) release ??= stageOverlayCoordinator.acquireHide('room-confirm');
      if (s.confirming === false) {
        release?.();
        release = undefined;
      }
      if (s.dock && s.reply) audioActive = s.dock.recording || s.reply.speaking;
      if (s.reply)
        set(
          (prev) =>
            ({ ...s, selection: s.selection === undefined ? prev?.selection : s.selection }) as RoomState,
        );

      const patch = s.stream;
      if (patch)
        set((prev) => {
          if (!prev) return prev;
          const rows = prev.rows.map((row) =>
            row.id === patch.rowId && row.job?.status === 'running'
              ? {
                  ...row,
                  text: patch.text,
                  job: { ...row.job, progress: patch.progress, activities: patch.activities },
                }
              : row,
          );
          return { ...prev, rows };
        });
      if (s.setup) open('语音输入');
      if (s.draft !== undefined) retain(s.draft);
      if (s.recovery) recover((list) => [...list, { ...s.recovery!, files: [] }]);
      if (s.deleted) {
        sequence.current++;
        recover([]);
        open('');
        edit('');
        retain('');
        attach([]);
        preview('');
        mode(undefined);
      }
      if (s.crop) {
        preview(s.crop.image);
        open('历史选区');
      }
      if (s.microphoneError) {
        open('');
        fail(s.microphoneError);
      }
      if (s.audio === 'start' && s.captureId) void audio.record(s.captureId);
      if (s.audio === 'end' && s.captureId) audio.end(s.captureId);
      if (s.audio === 'stop') audio.stop();
      if (s.level !== undefined) level.current?.sample(s.level);
    });
    return () => {
      release?.();
      off();
      audio.stop();
      window.removeEventListener('blur', blur);
    };
  }, [id]);
  useEffect(() => {
    if (!state?.dock.recording || !visible || !canvas.current) return;
    const meter = (level.current = audioEnvelope(canvas.current));
    meter.show(true);
    return () => meter.show(false);
  }, [state?.dock.recording, visible]);
  useLayoutEffect(() => {
    const el = scroll.current;
    if (el && visible && follow.current) el.scrollTop = el.scrollHeight;
  }, [state?.rows, visible]);
  useEffect(() => {
    if (!visible) return;
    const esc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (e.target instanceof HTMLElement && e.target.closest('[role="dialog"]')) return;
      if (drawer) open('');
      else if (state?.dock.recording) void send('cancel');
      else if (state?.reply.speaking) void send('silence');
      else if (intent) {
        sequence.current++;
        mode(undefined);
      } else if (!state?.centered) close();
    };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [drawer, visible, state, intent]);
  useEffect(() => {
    if (drawer === '语音输入')
      select(state?.engine && state.engine !== 'text' ? state.engine : mac ? 'local' : 'cloud');
  }, [drawer, state?.engine]);
  if (!state) return null;
  const { dock: d, selection: p, reply, rows, centered } = state;
  const { members } = reply;
  const member = (id: string) => members.find((m) => m.id === id);
  const current = member(reply.target);
  function choose(m: Member, picker = false) {
    sequence.current++;
    const next = picker ? m : current === m ? members[0] : m;
    const clean = members.some((x) => text.startsWith('@' + x.name + ' '))
      ? text.slice(text.indexOf(' ') + 1)
      : text;
    edit(
      picker
        ? text.replace(/[@＠][^\s@＠]*$/, '@' + m.name + ' ')
        : (next.id === 'main' ? '' : '@' + next.name + ' ') + clean,
    );
    void send(
      next.id === 'main' && current ? 'choose' : 'target',
      next.id === 'main' && current ? current.id : next.id,
    );
    q.current?.focus();
  }
  const main = rows.find((r) => r.job?.status === 'running' && r.job.member === 'main')?.job;
  const stopping =
    main && !files.length && !text.trim() && (!reply.target || reply.target === 'main') && !intent;
  const submit = async () => {
    if (sending.current || uploading.current) return;
    if (stopping) return send('stop', { member: 'main', job: main.id });
    if (!text.trim() && !p && !files.length) return;
    if (intent && !text.trim()) return fail('请输入补充或排队内容');
    if (intent && files.length) return fail('请单独发送附件');
    const op = intent?.op ?? 'ask';
    const req = {
      text: text.trim() || (files.length ? '请分析附件' : '请分析这个选区'),
      files: files.map(({ name, bytes }) => ({ name, bytes })),
      job: intent?.job.id,
      member: intent?.job.member,
    };
    const pending = { text, files, intent, target: current?.id };
    const epoch = sequence.current;
    if (intent) {
      // Keep the addressed draft bound to this job until the host acknowledges it.
      sending.current = true;
      try {
        const accepted = await send(op, req);
        if (!accepted && sequence.current !== epoch) recover((list) => [...list, pending]);
        if (accepted && sequence.current === epoch) {
          edit('');
          mode(undefined);
          attach([]);
        }
      } finally {
        sending.current = false;
      }
      return;
    }
    edit('');
    attach([]);
    if (!(await send(op, req))) {
      if (sequence.current !== epoch) {
        recover((list) => [...list, pending]);
        return;
      }
      edit(text);
      attach(files);
      if (current) void send('target', current.id, true);
    }
  };
  const version = state.detached
    ? '目录失效'
    : d.buildPreview
      ? '未冻结构建'
      : centered
        ? '空目录'
        : state.demo
          ? '演示房'
          : d.fixed
            ? '当前画面'
            : d.version === 'working'
              ? '工作区最新'
              : d.version.slice(0, 7);
  const issue = typeof error === 'object' ? error.message : error || (reply.error && roomError(reply.error));
  const engineIssue = typeof error === 'object' ? error.engineIssue : !error && reply.engineIssue;
  const failed = !engineIssue && [...rows].reverse().find((row) => row.name === '我' || row.job?.engineIssue);
  const configure = (problem: NonNullable<Job['engineIssue']>) => (
    <button className="link" data-issue={problem.code} onClick={() => settings('cli-agents', problem.provider)}>
      去配置 / 登录引擎
    </button>
  );
  const lastWriter = state.unknown
    ? [...rows].reverse().find((row) => row.job?.member === 'main')
    : undefined;
  const unlock = state.unknown && (
    <button className="link danger" onClick={() => send('acknowledge')}>
      确认状态并解锁
    </button>
  );
  return (
    <div id="chat" hidden={!visible}>
      <div className="toolbar">
        <div className="row">
          <strong>讨论室</strong>
          <div className="spacer" />
          {reply.speaking && (
            <button id="muteChat" className="link" onClick={() => send('silence')}>
              停止播报
            </button>
          )}
          <button
            id="options"
            className="iconBtn"
            aria-label="讨论室设置"
            title="讨论室设置"
            onClick={() => open('讨论室设置')}
          >
            •••
          </button>
          {!centered && (
            <button
              title="关闭讨论室侧栏"
              aria-label="关闭讨论室侧栏"
              className="iconBtn closeSide"
              onClick={close}
            >
              <RoomIcon name="close" />
            </button>
          )}
        </div>
      </div>
      <div
        id="scroll"
        className="scroll"
        ref={scroll}
        onScroll={({ currentTarget: el }) => {
          if (el.clientHeight) follow.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 80;
        }}
      >
        {!rows.length && (
          <div id="empty">
            <div className="icon">⌖</div>
            <b>{centered ? '从一个想法开始讨论' : '从一个选区开始讨论'}</b>
            <p id="guide">
              {state.detached
                ? '可以继续讨论或添加附件。重定位文件夹后才能重新关联源码。'
                : centered
                  ? '描述你想做的产物，首个产物完成后会在这里打开。'
                  : '圈选页面或添加附件，和林夏讨论。也可以点头像，邀请其他智能体回答。'}
            </p>
          </div>
        )}
        <div id="messages" aria-live="polite">
          {rows.map((r) => {
            const m = member(r.member ?? '') ?? members.find((m) => m.name === r.name || m.role === r.name);
            const job = r.job;
            const mine = r.name === '我';
            const locate = () =>
              r.web && r.currentSelection ? send('locate') : send(r.external ? 'crop' : 'recall', r.id);
            const thumb = r.thumbnail ?? (r.currentSelection ? p?.image : undefined);
            return (
              <article key={r.id} id={'msg-' + r.id}>
                {mine ? (
                  <>
                    <div className="meta row">
                      <span className="spacer" />
                      {r.created &&
                        new Date(r.created).toLocaleString('zh-CN', {
                          month: 'numeric',
                          day: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      {r.snapshot && (
                        <button
                          className="link"
                          disabled={d.fixed || d.busy || !!d.buildPreview}
                          onClick={() => send('version', r.snapshot)}
                        >
                          {r.snapshot === 'working' ? '工作区最新' : r.snapshot.slice(0, 7)}
                        </button>
                      )}
                      你
                    </div>
                    <div className="question">
                      {r.label && (
                        <button className="snap" onClick={() => (r.image ? send('crop', r.id) : locate())}>
                          {thumb ? <img alt="" src={thumb} /> : '⌖ '} {r.label}
                          {r.external && !r.image ? ' · 仅保留关联' : ''}
                        </button>
                      )}
                      {r.files?.map((f, i) => (
                        <span key={i} className="fileRef">
                          {f.name}
                        </span>
                      ))}
                      {r.text}
                    </div>
                  </>
                ) : (
                  <div className="job">
                    <div className="agent row">
                      <Avatar member={m} />
                      <strong>{m?.name ?? r.name}</strong>
                      <small>{m?.role}</small>
                    </div>
                    {job?.source && <small>{job.source}</small>}
                    {job?.status === 'running' && (
                      <>
                        <div className="receipt">
                          {job.progress}
                          {job.queued ? ' · 下轮已排队' : ''}
                        </div>
                        <div className="actions row">
                          {(state.model.supportsSteer ? ['steer', 'queue'] : ['queue']).map((op) => (
                            <button
                              className="link"
                              key={op}
                              disabled={op === 'queue' && job.queued}
                              onClick={() => {
                                sequence.current++;
                                mode({ op, job });
                                q.current?.focus();
                              }}
                            >
                              {op === 'queue' ? '排队' : '补充 / 改向'}
                            </button>
                          ))}
                          <button
                            className="link danger"
                            onClick={() => send('stop', { member: job.member, job: job.id })}
                          >
                            停止{m?.name}
                          </button>
                        </div>
                      </>
                    )}
                    {!!job?.activities?.length && (
                      <details className="workSteps" key={job.status} open={job.status === 'running'}>
                        <summary>工作过程 · {job.activities.length} 步</summary>
                        <ol>
                          {job.activities.map((step) => (
                            <li key={step.id} data-kind={step.kind} data-status={step.status}>
                              <span>
                                {
                                  {
                                    running: '进行中',
                                    completed: '完成',
                                    failed: '失败',
                                    declined: '已拒绝',
                                  }[step.status]
                                }
                              </span>
                              {step.label}
                              {step.detail && ' · ' + step.detail}
                            </li>
                          ))}
                        </ol>
                      </details>
                    )}
                    <RoomMarkdown text={r.text} />
                    {r === failed && job?.engineIssue && configure(job.engineIssue)}
                    {r === lastWriter && unlock}
                    {job?.status === 'canceled' && (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          void send('resume', {
                            job: job.id,
                            member: new FormData(e.currentTarget).get('member'),
                          });
                        }}
                      >
                        <select name="member" defaultValue={job.member}>
                          {members.map((x) => (
                            <option value={x.id} key={x.id}>
                              {x === m ? '恢复给' : '改派给'}
                              {x.name}
                            </option>
                          ))}
                        </select>
                        <button className="link">用当前选区继续</button>
                      </form>
                    )}
                    {job?.assignments?.length ? (
                      <>
                        {job.assignments.map((x) => (
                          <p key={x.member}>
                            {member(x.member)?.name} · {x.question}
                          </p>
                        ))}
                        <button className="link" onClick={() => send('delegate', { job: job.id })}>
                          确认分工并发送本选区
                        </button>
                      </>
                    ) : null}
                    {job?.review && (
                      <details>
                        <summary>独立核对 · {job.id.slice(0, 7)}</summary>
                        <RoomMarkdown text={job.review} />
                      </details>
                    )}
                  </div>
                )}
                {job?.status !== 'running' && (
                  <div className="row actions">
                    {!mine && (
                      <button className="link" onClick={() => send('replay', r.id)}>
                        重播
                      </button>
                    )}
                    {r.label && (
                      <button className="link" onClick={locate}>
                        定位
                      </button>
                    )}
                    {job && p && !job.review && job.status === 'completed' && (
                      <button className="link" onClick={() => send('review', { job: job.id })}>
                        独立核对选区
                      </button>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>
        {!lastWriter && unlock}
      </div>
      <div className="composer">
        {issue && (
          <div id="error" role="alert">
            {issue}
            {engineIssue && configure(engineIssue)}
          </div>
        )}
        {draft && (
          <div className="row" id="draft">
            <button
              className="link"
              onClick={() => {
                edit(draft);
                retain('');
              }}
            >
              取回语音草稿
            </button>
            未自动发送
            <button className="link" onClick={() => retain('')}>
              丢弃
            </button>
          </div>
        )}
        {recoveries.map((r, i) => (
          <div key={i} className="row">
            <button
              className="link"
              disabled={!!text || !!intent || !!files.length}
              onClick={() => {
                edit(r.text);
                attach(r.files);
                mode(r.intent);
                if (r.target) void send('target', r.target);
                recover((list) => list.filter((_, j) => i !== j));
              }}
            >
              取回{member(r.intent?.job.member ?? r.target ?? '')?.name}草稿
            </button>
            <button className="link" onClick={() => recover((list) => list.filter((_, j) => i !== j))}>
              丢弃
            </button>
          </div>
        ))}
        {intent && (
          <div>
            {intent.op === 'queue' ? '排队' : '补充 / 改向'} · {member(intent.job.member)?.name}
            {rows.find((r) => r.job?.id === intent.job.id)?.job?.status !== 'running' && (
              <button
                className="link"
                onClick={() => {
                  const m = member(intent.job.member);
                  if (!m) return;
                  sequence.current++;
                  edit('@' + m.name + ' ' + text);
                  mode(undefined);
                  q.current?.focus();
                }}
              >
                改为新消息给{member(intent.job.member)?.name}
              </button>
            )}
            <button
              className="link"
              onClick={() => {
                sequence.current++;
                mode(undefined);
              }}
            >
              取消
            </button>
          </div>
        )}
        <div className="row rosterLine">
          <div id="avatars">
            {members.map((m) => (
              <button
                key={m.id}
                className={
                  'person ' + m.id + (current === m ? ' chosen' : '') + (m.working ? ' working' : '')
                }
                aria-pressed={current === m}
                title={m.name + ' · ' + m.role}
                onClick={() => choose(m)}
              >
                <Avatar member={m} />
              </button>
            ))}
          </div>
          <div className="spacer" />
          <button
            id="invite"
            className="link"
            disabled={members.length >= 6}
            onClick={() => open('邀请智能体')}
          >
            <RoomIcon name="plus" />
            邀请
          </button>
        </div>
        {/[@＠][^\s@＠]*$/.test(text) && (
          <div id="picker">
            {members.map((m) => (
              <button className={'person ' + m.handle} key={m.id} onClick={() => choose(m, true)}>
                {m.name} · {m.role}
              </button>
            ))}
          </div>
        )}
        <div
          id="inputBox"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            e.stopPropagation();
            void addFiles(e.dataTransfer.files);
          }}
          onPaste={(e) => {
            if (e.clipboardData.files.length) {
              e.preventDefault();
              e.stopPropagation();
              void addFiles(e.clipboardData.files);
            }
          }}
        >
          {!state.model.images && (p?.image || files.some((f) => f.image)) && (
            <small>OpenCode 不支持原生图像输入，仅传递临时图片路径与文字定位</small>
          )}
          {files.length > 0 && (
            <div id="materials">
              {files.map((f, i) => (
                <div className="fileChip" key={i}>
                  {f.image && <img src={f.image} alt="" />}
                  <span>{f.name}</span>
                  <button
                    aria-label={'移除 ' + f.name}
                    onClick={() => {
                      sequence.current++;
                      attach(files.filter((_, j) => i !== j));
                    }}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}
          {p && (
            <div id="chatSelection" className="row">
              <button
                id="chatLocate"
                onClick={() => {
                  void send('locate');
                  if (p.image) {
                    preview(p.image);
                    open('当前选区');
                  }
                }}
              >
                {p.image && <img src={p.image} alt="" />}
                <span>已选 · {p.label}</span>
              </button>
              <button className="iconBtn" id="chatClear" aria-label="取消选区" onClick={() => send('clear')}>
                <RoomIcon name="close" />
              </button>
            </div>
          )}
          <div id="composeText" hidden={d.recording}>
            <textarea
              ref={q}
              id="question"
              maxLength={1200}
              rows={2}
              aria-label="讨论内容"
              placeholder="说说你的想法，输入 @ 点名…"
              value={text}
              onChange={(e) => {
                sequence.current++;
                edit(e.target.value);
                if (
                  current &&
                  current.id !== 'main' &&
                  text.startsWith('@' + current.name + ' ') &&
                  !e.target.value.startsWith('@' + current.name + ' ')
                )
                  void send('choose', current.id);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  if (e.repeat) return;
                  void submit();
                }
              }}
            />
            <div id="composeBar">
              <div className="barGroup">
                <input
                  type="file"
                  multiple
                  hidden
                  ref={picker}
                  id="filePicker"
                  onChange={(e) => {
                    if (e.target.files) void addFiles(e.target.files);
                    e.target.value = '';
                  }}
                />
                <button
                  id="attach"
                  aria-label="上传附件"
                  title="添加图片、文本或代码 · 最多 4 个，图片每个 5 MB，文本合计 32 KB"
                  onClick={() => picker.current?.click()}
                >
                  <RoomIcon name="plus" />
                </button>
                <label className="compactMenu" id="policyLabel">
                  <span>{state.approval === 'confirm' ? '发送前确认' : '帮我批准'}</span>
                  <select
                    id="approval"
                    aria-label="批准设置"
                    value={state.approval}
                    onChange={(e) => send('approval', e.target.value)}
                  >
                    <option value="auto">帮我批准</option>
                    <option value="confirm">发送前确认</option>
                  </select>
                </label>
              </div>
              <label className="compactMenu" id="versionMenu" title={version}>
                <span>{version}</span>
                <select
                  id="chatVersion"
                  aria-label="切换版本"
                  disabled={d.fixed || d.busy || centered}
                  value={d.version}
                  onChange={(e) => send('version', e.target.value)}
                >
                  {d.versions.map((v) => (
                    <option value={v.key} key={v.key}>
                      {v.label}
                    </option>
                  ))}
                  {!d.fixed && !d.buildPreview && <option value="save">＋ 保存对比点</option>}
                  <option value="latest">检查并加载工作区更新</option>
                </select>
              </label>
              <div className="barGroup end">
                <button id="chatArea" disabled={!ready || !d.ready || centered} onClick={() => send('area')}>
                  圈选
                </button>
                <button
                  id="chatMic"
                  disabled={d.busy && d.enabled}
                  aria-label="语音输入"
                  title={d.enabled ? '语音输入' : '启用语音'}
                  onClick={() => (d.enabled ? send('start') : open('语音输入'))}
                >
                  <RoomIcon name="mic" />
                </button>
                <button
                  id="ask"
                  className={stopping ? 'stop' : ''}
                  aria-label={stopping ? '停止林夏' : '发送'}
                  disabled={!stopping && !text.trim() && !p && !files.length}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && e.repeat) e.preventDefault();
                  }}
                  onClick={submit}
                >
                  {arrow}
                </button>
              </div>
            </div>
          </div>
          <div id="chatRecording" hidden={!d.recording}>
            <div id="chatTranscript">{d.transcript || (d.ending ? '正在转写…' : '正在聆听')}</div>
            <div className="row">
              <button
                id="chatCancel"
                aria-label="取消录音"
                className="iconBtn"
                onClick={() => send('cancel')}
              >
                <RoomIcon name="close" />
              </button>
              <canvas ref={canvas} id="chatWave" />
              <button
                id="chatFinish"
                disabled={d.ending}
                title="结束并发送语音"
                onClick={() => send('release')}
              >
                {arrow}
              </button>
            </div>
          </div>
        </div>
      </div>
      {drawer && (
        <div id="drawer">
          <div className="row">
            <strong>{drawer}</strong>
            <div className="spacer" />
            <button
              onClick={() => {
                fail('');
                open('');
              }}
            >
              返回
            </button>
          </div>
          <div id="details">
            {issue && <p role="alert">{issue}</p>}
            {drawer === '讨论室设置' ? (
              <>
                <div className="row">
                  <label>
                    <input
                      type="checkbox"
                      checked={state.speak}
                      onChange={(e) => send('speak', e.target.checked)}
                    />
                    自动播报回复
                  </label>
                  <div className="spacer" />
                  <button
                    className="link"
                    onClick={() => {
                      select(state.engine === 'text' ? (mac ? 'local' : 'cloud') : state.engine);
                      open('语音输入');
                    }}
                  >
                    语音设置
                  </button>
                </div>
                <p>
                  {rows.filter((x) => x.name === '我').length} 轮 · 本地保存 {state.usage}
                </p>
                <label>
                  <input
                    type="checkbox"
                    checked={state.associate}
                    disabled={state.demo || state.detached || d.busy}
                    onChange={(e) => send('associate', e.target.checked)}
                  />
                  自动关联源码
                </label>
                <p>
                  根据选区和问题自动提供相关源码。关闭后不再附加新源码摘录，已发送的内容仍可能保留在线程中。
                </p>
                {!state.demo && (
                  <>
                    <p>
                      {state.detached ? '目录失效' : '已绑定'} · {state.project}
                    </p>
                    {move && state.detached && (
                      <button className="link" onClick={move}>
                        重定位文件夹
                      </button>
                    )}
                  </>
                )}
                <RoomModelSettings
                  key={JSON.stringify([
                    state.model.mode,
                    state.model.provider,
                    state.model.model,
                    state.model.effort,
                  ])}
                  state={state}
                  save={(value) => send('model', value)}
                  manage={() => settings('cli-agents')}
                />
                <h4>本地数据</h4>
                <button className="link danger" onClick={() => send('delete')}>
                  删除当前讨论
                </button>
              </>
            ) : drawer === '邀请智能体' ? (
              <>
                <p>为当前讨论室添加一位只读助手。点击头像或输入 @名字 给它分配工作。</p>
                <input
                  id="guestName"
                  autoFocus
                  className="field"
                  placeholder="名字，如 小满"
                  maxLength={12}
                  value={name}
                  onChange={(e) => rename(e.target.value)}
                />
                <input
                  id="guestRole"
                  className="field"
                  placeholder="职责，如 测试验收"
                  maxLength={32}
                  value={role}
                  onChange={(e) => describe(e.target.value)}
                />
                <button
                  className="primary"
                  onClick={async () => {
                    if (await send('invite', { name, role })) {
                      rename('');
                      describe('');
                      open('');
                    }
                  }}
                >
                  加入讨论室
                </button>
              </>
            ) : drawer === '语音输入' ? (
              <>
                <h4>语音识别方式</h4>
                <select className="field" value={engine} onChange={(e) => select(e.target.value)}>
                  <option disabled={!mac} value="local">
                    macOS · 本机普通话
                  </option>
                  <option disabled={state.demo} value="cloud">
                    讯飞 · 中文转写
                  </option>
                </select>
                {!mac && <p>Windows 暂不支持本机语音识别，请选择讯飞云端或使用文字</p>}
                {state.demo ? (
                  <p>演示房不启用云端识别</p>
                ) : (
                  engine === 'cloud' && (
                    <>
                      <p>录音将发送到讯飞转写。请在设置中填写 APPID、APIKey、APISecret。</p>
                      <button className="link" onClick={() => settings('voice-input')}>
                        配置讯飞
                      </button>
                    </>
                  )
                )}
                {engine === 'local' && (
                  <p>音频仅在本机转写，不保存录音。需要 macOS 26 和本机中文语音模型。</p>
                )}
                <h4>点击开始，再次点击发送</h4>
                <p>
                  终稿会和当前选区、允许的证据一起发给所选助手。点击取消、按 Esc
                  或切到其他窗口可放弃本次录音。
                </p>
                <button
                  className="primary"
                  disabled={state.demo && !mac}
                  onClick={async () => {
                    if (await send('engine', engine)) open('');
                  }}
                >
                  启用麦克风
                </button>
                {d.enabled && (
                  <button className="link" onClick={() => send('engine', 'text')}>
                    关闭语音输入
                  </button>
                )}
              </>
            ) : (
              <>
                <img src={image} alt="已确认的历史选区" />
                {drawer === '当前选区' && (
                  <button
                    className="link"
                    onClick={() => {
                      open('');
                      void send('locate');
                    }}
                  >
                    定位
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
