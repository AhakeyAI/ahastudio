// Adapted from Orca 9632b2a32d1, native-chat/tools/runs/NativeChatBrowserPageButton.tsx.
// Copyright (c) 2026 Lovecast Inc. MIT. See THIRD_PARTY_NOTICES.md.
import { useSyncExternalStore } from 'react';
import { Globe, ArrowUpRight } from 'lucide-react';

type Link = { session: string; site: string; show: () => void };
let current: Link | undefined;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function update(value?: Link) {
  current = value;
  for (const listener of listeners) listener();
}
// Only a live page in the active conversation can be offered. Never reopen a URL.
export function offerVerifiedPage(link: Link) {
  update(link);
  return () => {
    if (current === link) update();
  };
}
export function VerifiedPageLink({ session }: { session: string }) {
  const snapshot = () => (current?.session === session ? current : undefined);
  const link = useSyncExternalStore(subscribe, snapshot, snapshot);
  if (!link) return null;
  return (
    <button
      className="ab-return"
      type="button"
      aria-label="查看验证过的网页"
      title="返回原网页，不会重新启动验证"
      onClick={link.show}
    >
      <Globe size={13} />
      <span>查看网页 · {link.site}</span>
      <ArrowUpRight size={12} />
    </button>
  );
}
