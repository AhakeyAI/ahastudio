import { baseKind } from './versions.js';
import { digest } from './history.js';
import { intentOf, type Evidence, type FocusItem, type LineSelection } from './evidence.js';

export interface EvidenceIndex {
  projectContext(items: readonly FocusItem[], question: string, kind: string): Evidence[];
  fileEvidence?(range: LineSelection): Evidence;
}

export interface DiscussionFocus {
  token: string;
  buildId: string;
  kind?: string;
  fileRange?: LineSelection;
  hash?: string;
  image?: string;
  items: readonly FocusItem[];
}

export interface DiscussionThread {
  id: string;
  kind: string;
  turns: readonly {
    id: string;
    status: string;
    question: string;
    answer?: string;
    label: string;
    pin?: boolean;
    stale?: boolean;
    generation?: number;
    focusRef?: string;
    buildId?: string;
    withCode?: boolean;
  }[];
  session: {
    generation: number;
    recover?: boolean;
    threadId?: string;
    build?: string;
    focus?: string;
    fingerprint?: string;
    delivered: readonly string[];
    tokens?: {ratio: number} | null;
    volume: number;
  };
}

const continuation = /^(?:好的?|可以|继续|就这样|按(?:照)?(?:你|上面|刚才|之前|这个|该|前面|原来|上一轮|上次).{0,20}(?:修改|改|做|执行|调整|实施|办|落实)|(?:采纳|同意|确认)(?:你的)?(?:建议|方案)?)[。！!，\s吧了]*$/;
type Intent = ReturnType<typeof intentOf> | 'file' | 'continuation';
interface Decision {
  intent: Intent;
  reason: string;
  allowed: boolean;
  entries: Evidence[];
  same: boolean;
  fingerprint?: string;
}

export class SourceContextManager {
  constructor(readonly index: EvidenceIndex, readonly buildId?: string) {}

  decide(room: DiscussionThread, focus: DiscussionFocus, question: string, enabled: boolean, recovering: boolean): Decision {
    if (this.buildId && focus.buildId !== this.buildId) throw Error('产物已切换，请重新选取');
    const fingerprint = focus.hash && digest(JSON.stringify([focus.buildId, focus.hash,
      focus.items.map(i => [i.key, i.label, i.x, i.y, i.selected, i.locations])]));
    const matched = !recovering && !!fingerprint && room.session.fingerprint === fingerprint;
    if (focus.kind === 'file' || focus.fileRange) {
      if (!enabled) throw Error('请先在讨论设置中启用「自动关联源码」，再发送文件选区');
      if (!focus.fileRange || !this.index.fileEvidence) throw Error('文件选区已失效，请重新圈选');
      const entry = this.index.fileEvidence(focus.fileRange);
      const reused = !recovering && room.session.delivered?.includes(entry.id);
      const reason = reused ? '沿用已发送的文件选区' : '仅发送文件中明确圈选的完整行';
      return { intent: 'file', reason, allowed: true, entries: [entry], same: matched, fingerprint };
    }
    const same = matched || (!recovering && room.session.focus === focus.token);
    const intent = continuation.test(question.trim()) ? 'continuation' : intentOf(question);
    const allowed = enabled && intent !== 'visual' && !!focus.items.length;
    const reason = !enabled ? '本产品已关闭源码访问' : !focus.items.length ? '未选取界面，本轮仅使用对话' :
      intent === 'visual' ? '按画面回答，无需源码' : intent === 'continuation' ? '沿用已有讨论，仅在需要时补读' :
      intent === 'style' ? '优先查找样式定义' : intent === 'implementation' ? '追踪组件和调用逻辑' :
      same ? '沿用选区，按问题补充证据' : '按选区关联产品代码';
    const entries = allowed ? this.index.projectContext(focus.items, question, baseKind(room.kind)) : [];
    return { intent, reason, allowed, entries, same, fingerprint };
  }
}
