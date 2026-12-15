// Completion for `/brain` drafts: subcommands first, then the entry a subcommand acts on.
// Every suggestion only inserts or runs the same command text the person could type.
import type { BrainPick } from '../types';

export interface BrainSuggestion {
  id: string;
  label: string;
  description: string;
  /** Short ID or example shown next to the label. */
  hint?: string;
  badge?: string;
  icon: 'action' | 'entry' | 'search' | 'remember' | 'batch';
  /** Composer text to insert, or the command to run when `run` is set. */
  text: string;
  run?: boolean;
}

export interface BrainMenu {
  stage: 'action' | 'option' | 'entry';
  key: string;
  heading: string;
  empty: string;
  loading: boolean;
  items: BrainSuggestion[];
  /** Enter picks the highlighted item instead of sending the draft as typed. */
  enterPicks: boolean;
}

interface ActionSpec {
  id: string;
  label: string;
  description: string;
  keywords: readonly string[];
  text: string;
  run?: true;
  member?: true;
  /** Offered only while the host has maintenance on. */
  maintenance?: true;
  hint?: string;
}

const ACTIONS: readonly ActionSpec[] = [
  { id: 'list', label: '/brain list', description: '列出本会话生效的记忆', keywords: ['列表', '生效', '查看', 'active'], text: '/brain list', run: true, member: true },
  { id: 'list pending', label: '/brain list pending', description: '列出等你审核的候选', keywords: ['待审', '审核', '候选', 'pending', 'review'], text: '/brain list pending', run: true },
  { id: 'remember', label: '/brain 记住：…', description: '记下一条决定或约定（待审，你批准后才生效）', keywords: ['记住', '记下', '新建', '决策', '约定', 'remember', 'propose'], text: '/brain 记住：' },
  { id: 'me', label: '/brain me', description: '列出全局偏好（对所有项目生效）', keywords: ['全局', '偏好', '所有项目', '我的', 'preference'], text: '/brain me', run: true },
  { id: 'me remember', label: '/brain me 记住：…', description: '记下一条全局偏好（待审，你批准后对所有项目生效）', keywords: ['全局', '偏好', '习惯', '所有项目'], text: '/brain me 记住：' },
  { id: 'show', label: '/brain show', description: '查看一条记忆的详情和依据', keywords: ['查看', '详情', '依据'], text: '/brain show ', member: true, hint: '选择条目' },
  { id: 'approve', label: '/brain approve', description: '批准一条待审候选', keywords: ['批准', '通过', '同意'], text: '/brain approve ', hint: '选择条目' },
  { id: 'reject', label: '/brain reject', description: '驳回一条待审候选', keywords: ['驳回', '拒绝'], text: '/brain reject ', hint: '选择条目' },
  { id: 'me approve all', label: '/brain me approve all', description: '预览后整批批准你自己写的或导入的全局偏好', keywords: ['整批', '导入', '全局'], text: '/brain me approve all', run: true },
  { id: 'revoke', label: '/brain revoke', description: '撤销一条已生效的记忆', keywords: ['撤销', '删除', '作废'], text: '/brain revoke ', hint: '选择条目' },
  { id: 'edit', label: '/brain edit', description: '修改正文，会带出当前内容', keywords: ['修改', '编辑', '正文', '更正'], text: '/brain edit ', hint: '选择条目' },
  { id: 'retitle', label: '/brain retitle', description: '修改标题，会带出当前标题', keywords: ['标题', '改名'], text: '/brain retitle ', hint: '选择条目' },
  { id: 'rewrite', label: '/brain rewrite', description: '同时修改标题和正文：新标题 | 新正文', keywords: ['改写', '修改', '标题', '正文'], text: '/brain rewrite ', hint: '选择条目' },
  { id: 'global', label: '/brain global', description: '把一条项目记忆复制为待审的全局偏好', keywords: ['全局', '偏好', '所有项目', '提升'], text: '/brain global ', hint: '选择条目' },
  { id: 'scope', label: '/brain scope', description: '调整适用范围：分支、平台、任务', keywords: ['范围', '分支', '平台', '任务'], text: '/brain scope ', hint: '选择条目' },
  { id: 'rank', label: '/brain rank', description: '调整硬约束、常驻和优先级', keywords: ['优先级', '硬约束', '常驻', '排序'], text: '/brain rank ', hint: '选择条目' },
  { id: 'verify', label: '/brain verify', description: '依据文件变了：以当前文件为新的核验基线', keywords: ['核验', '基线', '复核', '依据'], text: '/brain verify ', hint: '选择条目' },
  { id: 'quote', label: '/brain quote', description: '把一条记忆附到下一条消息', keywords: ['引用', '附带', '附上'], text: '/brain quote ', hint: '选择条目' },
  { id: 'link', label: '/brain link', description: '用一条依据已核对的待审候选更新需复核的记忆：先选条目，再填候选 ID', keywords: ['关联', '替换', '复核', '候选', 'link'], text: '/brain link ', hint: '选择需复核的条目', maintenance: true },
  { id: 'restore', label: '/brain restore', description: '把已撤销的记忆恢复为待审候选（历史不变）', keywords: ['恢复', '撤回撤销', 'restore'], text: '/brain restore ', hint: '选择已撤销的条目', maintenance: true },
  { id: 'history', label: '/brain history', description: '查看一条记忆的修订历史', keywords: ['历史', '修订', '版本'], text: '/brain history ', hint: '选择条目' },
  { id: 'list all', label: '/brain list all', description: '列出全部记忆，包括已驳回和已撤销', keywords: ['全部', '所有', 'all'], text: '/brain list all', run: true },
  { id: 'seed', label: '/brain seed', description: '从仓库文档和任务中提取候选（仍需你审核）', keywords: ['提取', '导入', '扫描', '种子'], text: '/brain seed', run: true },
  { id: 'batch', label: '/brain batch', description: '打开一个待审批次，勾选批准', keywords: ['批次', '批量'], text: '/brain batch ', hint: '选择批次' },
  { id: 'purge', label: '/brain purge', description: '永久清除一条记忆及其历史（需要确认码）', keywords: ['清除', '永久', '彻底删除'], text: '/brain purge ', hint: '选择条目' },
  { id: 'projects', label: '/brain projects', description: '查看本机绑定的项目', keywords: ['项目', '绑定'], text: '/brain projects', run: true },
  { id: 'help', label: '/brain help', description: '查看全部写法', keywords: ['帮助', '用法', '说明'], text: '/brain help', run: true, member: true },
];
const RUNNABLE = new Set(['list', 'help', 'seed', 'projects', 'retry', 'recover', 'me']);
const ENTRY_ACTIONS = new Set(['show', 'history', 'quote', 'approve', 'reject', 'revoke', 'verify', 'edit', 'retitle',
  'scope', 'rank', 'purge', 'batch', 'rewrite', 'global', 'link', 'restore']);
const MEMBER_ENTRY_ACTIONS = new Set(['show']);
const REMEMBER = /^(?:记住|记下|remember\b)/iu;
const MAX_ENTRIES = 30;

/** Lower is better: subcommand prefix, then keyword, then description; null when nothing matches. */
function actionScore(spec: ActionSpec, query: string) {
  if (!query || spec.id.startsWith(query)) return 0;
  if (spec.keywords.some((k) => k.toLowerCase().includes(query))) return 1;
  return spec.description.includes(query) ? 2 : null;
}

function actionStage(query: string, member: boolean, maintenance: boolean): BrainMenu {
  const q = query.toLowerCase();
  const specs = ACTIONS.flatMap((spec) => {
    const score = (member && !spec.member) || (!maintenance && spec.maintenance) ? null : actionScore(spec, q);
    return score === null ? [] : [{ spec, score }];
  }).sort((a, b) => a.score - b.score).map(({ spec }) => spec);
  const items: BrainSuggestion[] = specs.map((spec) => ({
    id: 'brain:' + spec.id, label: spec.label, description: spec.description, icon: spec.id === 'remember' ? 'remember' : 'action',
    text: spec.text, ...(spec.run ? { run: true } : {}), ...(spec.hint ? { hint: spec.hint } : {}),
  }));
  const exact = ACTIONS.some((spec) => spec.id === q);
  if (query && !exact) {
    const free: BrainSuggestion[] = [
      { id: 'brain:search', label: '搜索「' + query + '」', description: '在记忆标题、正文和标签中查找', icon: 'search', text: '/brain search ' + query, run: true },
      ...(!member && !/^[a-z]+$/iu.test(query)
        ? [{ id: 'brain:remember-text', label: '记住「' + query + '」', description: '作为待审决策记下，可继续补充理由', icon: 'remember' as const, text: '/brain 记住：' + query }]
        : []),
    ];
    // Text that matches no subcommand is most likely a topic to search for.
    if (specs.length) items.push(...free);
    else items.unshift(...free);
  }
  return {
    stage: 'action', key: 'action:' + q, heading: '项目记忆 · 选择操作，或直接输入关键词搜索', empty: '没有匹配的操作',
    loading: false, items, enterPicks: Boolean(q) && !(exact && RUNNABLE.has(q)),
  };
}

function optionStage(query: string, member: boolean): BrainMenu {
  const options = [
    { id: 'active', label: '生效', description: '本会话当前生效的记忆' },
    ...(!member ? [
      { id: 'pending', label: '待审', description: '等你审核的候选' },
      { id: 'all', label: '全部', description: '包括已驳回和已撤销' },
    ] : []),
  ].filter((option) => option.id.startsWith(query.toLowerCase()) || option.label.includes(query));
  return {
    stage: 'option', key: 'option:' + query, heading: '列出哪些记忆', empty: '可选 active、pending、all', loading: false,
    items: options.map((option) => ({
      id: 'brain:list:' + option.id, label: option.label, hint: option.id, description: option.description, icon: 'action',
      text: '/brain list ' + option.id, run: true,
    })),
    enterPicks: options.length > 0,
  };
}

function entryText(action: string, pick: BrainPick) {
  const ref = pick.short + '@r' + pick.revision;
  switch (action) {
    case 'edit': return '/brain edit ' + ref + ' ' + (pick.body ?? '');
    case 'retitle': return '/brain retitle ' + ref + ' ' + pick.title;
    case 'rewrite': return '/brain rewrite ' + ref + ' ' + pick.title + ' | ' + (pick.body ?? '');
    case 'scope': return '/brain scope ' + ref + ' ' + (pick.scopeArgs ?? 'project');
    case 'rank': return '/brain rank ' + ref + ' ' + (pick.rankArgs ?? '0 0 0');
    case 'approve': case 'reject': case 'revoke': case 'verify': case 'restore': return '/brain ' + action + ' ' + ref;
    // The candidate follows: the person types or pastes its ID.
    case 'link': return '/brain link ' + ref + ' ';
    default: return '/brain ' + action + ' ' + pick.short;
  }
}

function eligibleFor(action: string, pick: BrainPick) {
  switch (action) {
    case 'approve': case 'reject': return pick.status === 'pending';
    case 'quote': return pick.status === 'confirmed' && pick.active;
    case 'restore': return pick.status === 'revoked';
    case 'link': return pick.status === 'confirmed';
    case 'revoke': case 'verify': case 'edit': case 'retitle': case 'rewrite': case 'scope': case 'rank': return pick.status === 'confirmed';
    // Only project-wide entries can follow the person elsewhere; the host also refuses ones tied to code.
    case 'global': return pick.status === 'confirmed' && (pick.scopeArgs ?? 'project') === 'project';
    default: return true;
  }
}

function entryStage(action: string, query: string, picks: readonly BrainPick[] | null): BrainMenu {
  const q = query.toLowerCase();
  const base = { stage: 'entry' as const, key: 'entry:' + action + ':' + q, loading: picks === null };
  if (action === 'batch') {
    const batches = new Map<string, number>();
    for (const pick of picks ?? []) if (pick.batch) batches.set(pick.batch, (batches.get(pick.batch) ?? 0) + 1);
    const items = [...batches].filter(([batch]) => batch.startsWith(q)).map(([batch, count]): BrainSuggestion => ({
      id: 'brain:batch:' + batch, label: '批次 ' + batch, description: count + ' 条待审', icon: 'batch',
      text: '/brain batch ' + batch, run: true,
    }));
    return { ...base, heading: '选择待审批次', empty: picks === null ? '正在读取记忆…' : '没有待审批次', items, enterPicks: items.length > 0 };
  }
  const items: BrainSuggestion[] = [];
  for (const pick of picks ?? []) {
    if (items.length >= MAX_ENTRIES) break;
    if (!eligibleFor(action, pick)) continue;
    if (q && !pick.short.startsWith(q) && !pick.title.toLowerCase().includes(q)) continue;
    const inBatch = (action === 'approve' || action === 'reject') && pick.batch;
    items.push({
      id: 'brain:entry:' + pick.id, label: pick.title, hint: pick.short,
      badge: pick.statusLabel + (pick.status === 'confirmed' && !pick.active ? ' · 不适用本会话' : ''),
      description: inBatch ? '属于批次 ' + pick.batch + '，需在批次里一起审核' : pick.scope, icon: inBatch ? 'batch' : 'entry',
      text: inBatch ? '/brain batch ' + pick.batch : entryText(action, pick),
      ...(inBatch || action === 'show' || action === 'history' || action === 'quote' ? { run: true } : {}),
    });
  }
  const empty = picks === null ? '正在读取记忆…' : q ? '没有匹配「' + query + '」的条目' :
    action === 'approve' || action === 'reject' ? '没有待审的候选' : '没有可选的条目';
  return { ...base, heading: '选择条目 · 输入标题或短 ID 过滤', empty, items, enterPicks: items.length > 0 };
}

/**
 * The menu for a `/brain …` draft, or null when the draft needs no help (a finished command, a
 * `记住` phrase, or free text after the entry).
 */
export function brainMenu(draft: string, picks: readonly BrainPick[] | null,
  opts: { member?: boolean; maintenance?: boolean } = {}): BrainMenu | null {
  const match = /^\s*\/brain\s+([\s\S]*)$/iu.exec(draft);
  if (!match) return null;
  const rest = match[1]!;
  const member = Boolean(opts.member);
  const maintenance = Boolean(opts.maintenance);
  if (REMEMBER.test(rest)) return null;
  if (!/\s/u.test(rest)) return actionStage(rest, member, maintenance);
  const parts = /^(\S+)\s+(\S*)$/u.exec(rest);
  if (!parts) return null;
  const action = parts[1]!.toLowerCase();
  const query = parts[2]!;
  if (action === 'list') return optionStage(query, member);
  if (!ENTRY_ACTIONS.has(action) || (member && !MEMBER_ENTRY_ACTIONS.has(action))) return null;
  if (!maintenance && ACTIONS.some((spec) => spec.id === action && spec.maintenance)) return null;
  // A revision or an exact short ID means the entry is already chosen.
  if (/@r\d+$/iu.test(query) || picks?.some((pick) => pick.short === query.toLowerCase() || pick.id === query.toLowerCase())) return null;
  return entryStage(action, query, picks);
}

/** True when the draft is in a stage whose rows come from the entry list. */
export const brainMenuNeedsEntries = (draft: string) => /^\s*\/brain\s+\S*/iu.test(draft);
