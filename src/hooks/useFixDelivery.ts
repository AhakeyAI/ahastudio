import { useCallback, useRef, useState } from 'react';
import { composerTargets } from '../lib/composer-targets';
import { fixPromptNote, type FixTarget } from '../lib/fix-model';
import { failureText } from '../lib/forge-model';
import { toast } from '../lib/toast';
import type { ForgeFailure, ForgeFixPrompt, ForgeLinkOwner, ForgePlace, ForgeReply } from '../types';

export interface FixActions {
  /** Shows the conversation or Workstream. */
  open: (owner: ForgeLinkOwner) => void;
  /** Starts a desktop conversation in `cwd` and shows it; null when that failed, which was said already. */
  converse: (cwd: string) => Promise<string | null>;
  /** Projects the person works in. */
  folders: readonly string[];
}

/** One request, in its parts: what to say, where a new conversation works, and what the receiver belongs to from then on. */
export interface Delivery {
  reading: string;
  prompt: (coordinator: boolean) => Promise<ForgeReply<ForgeFixPrompt>>;
  preparing: string;
  checkout: (folders: string[]) => Promise<ForgeReply<{ cwd: string }>>;
  /** Null when there is nothing to connect. */
  connect: (owner: ForgeLinkOwner, target: FixTarget) => Promise<ForgeReply<void>> | null;
  /** Said when connecting failed. */
  apart: string;
}

/** Puts the request into the composer of a conversation, new or existing. It is never sent from here. */
export function useFixDelivery({ open, converse, folders }: FixActions): {
  step: string | null;
  failure: ForgeFailure | null;
  deliver: (request: Delivery, target: FixTarget, places: readonly ForgePlace[]) => Promise<boolean>;
} {
  const [step, setStep] = useState<string | null>(null);
  const [failure, setFailure] = useState<ForgeFailure | null>(null);
  const busy = useRef(false);

  const deliver = useCallback(async (request: Delivery, target: FixTarget, places: readonly ForgePlace[]) => {
    if (busy.current) return false;
    busy.current = true;
    setFailure(null);
    const fail = (reason?: ForgeFailure) => {
      setFailure(reason ?? { code: 'bad_response', message: '操作没有完成，请重试' });
      return false;
    };
    try {
      setStep(request.reading);
      const prompt = await request.prompt(target.coordinator);
      if (!prompt.ok) return fail(prompt.failure);
      let { sessionId } = target;
      if (!sessionId) {
        setStep(request.preparing);
        const checkout = await request.checkout([...new Set([...places.map(({ cwd }) => cwd), ...folders])].slice(0, 100));
        if (!checkout.ok) return fail(checkout.failure);
        setStep('正在新建对话…');
        sessionId = await converse(checkout.value.cwd);
        if (!sessionId) return fail({ code: 'bad_response', message: `没有打开新对话。代码在 ${checkout.value.cwd}` });
      }
      composerTargets.deliver(sessionId, prompt.value.text);
      const connected = await request.connect(target.key === 'new' ? `session:${sessionId}` : target.key, target);
      if (connected && !connected.ok) toast.error(`${request.apart}：${failureText(connected.failure)}`);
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
