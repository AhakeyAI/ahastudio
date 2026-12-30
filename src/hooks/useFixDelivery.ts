import { useCallback, useRef, useState } from 'react';
import { composerTargets } from '../lib/composer-targets';
import { fixPromptNote, type FixTarget } from '../lib/fix-model';
import { failureText } from '../lib/forge-model';
import { toast } from '../lib/toast';
import type { ForgeFailure, ForgeFixRequest, ForgeLinkOwner, ForgePlace } from '../types';

export interface FixActions {
  /** Shows the conversation or Workstream. */
  open: (owner: ForgeLinkOwner) => void;
  /** Starts a desktop conversation in `cwd` and shows it; null when that failed, which was said already. */
  converse: (cwd: string) => Promise<string | null>;
  /** Projects the person works in. */
  folders: readonly string[];
}

/** Puts the request into the composer of a conversation, new or existing. It is never sent from here. */
export function useFixDelivery({ open, converse, folders }: FixActions): {
  step: string | null;
  failure: ForgeFailure | null;
  deliver: (request: ForgeFixRequest, target: FixTarget, places: readonly ForgePlace[]) => Promise<boolean>;
} {
  const [step, setStep] = useState<string | null>(null);
  const [failure, setFailure] = useState<ForgeFailure | null>(null);
  const busy = useRef(false);

  const deliver = useCallback(async (request: ForgeFixRequest, target: FixTarget, places: readonly ForgePlace[]) => {
    const forge = window.vibeMeet.forge;
    if (!forge || busy.current) return false;
    busy.current = true;
    setFailure(null);
    const fail = (reason?: ForgeFailure) => {
      setFailure(reason ?? { code: 'bad_response', message: '操作没有完成，请重试' });
      return false;
    };
    try {
      setStep('正在读取日志和评论…');
      const prompt = await forge.fixPrompt({ ...request, ...(target.coordinator ? { coordinator: true } : {}) });
      if (!prompt.ok) return fail(prompt.failure);
      const { repo, number } = request;
      let { sessionId } = target;
      if (!sessionId) {
        setStep('正在准备 PR 分支的工作树…');
        const checkout = await forge.openCheckout({ repo, number, folders: [...new Set([...places.map(({ cwd }) => cwd), ...folders])].slice(0, 100) });
        if (!checkout.ok) return fail(checkout.failure);
        setStep('正在新建对话…');
        sessionId = await converse(checkout.value.cwd);
        if (!sessionId) return fail({ code: 'bad_response', message: `没有打开新对话。代码在 ${checkout.value.cwd}` });
      }
      composerTargets.deliver(sessionId, prompt.value.text);
      // Its fixes are pushed from the pull request's page, which has to know where they are.
      if (target.free) {
        const linked = await forge.link({ owner: target.key === 'new' ? `session:${sessionId}` : target.key, repo, number });
        if (!linked.ok) toast.error(`没有关联到 PR：${failureText(linked.failure)}`);
      }
      if (target.key !== 'new') open(target.key);
      const note = fixPromptNote(prompt.value);
      if (note) toast.info(note);
      toast.success('已填入输入框，检查后发送');
      return true;
    } catch {
      return fail();
    } finally {
      busy.current = false;
      setStep(null);
    }
  }, [open, converse, folders]);

  return { step, failure, deliver };
}
