import { ChevronDown, ExternalLink } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { timeAgo } from '../../lib/code-review-model';
import type { ForgeComment } from '../../types';
import { Avatar } from './forge-parts';
import { ForgeMarkdown, openWebPage } from './ForgeMarkdown';

export function Fold({ title, children }: { title: string; children: ReactNode }) {
  const [open, setOpen] = useState(true);
  return (
    <section className="crv-fold" aria-label={title}>
      <button type="button" className="crv-fold-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronDown size={13} aria-hidden="true" />{title}
      </button>
      {open && children}
    </section>
  );
}

/** Long descriptions start folded so the activity below stays in reach. */
export function Clamp({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [tall, setTall] = useState(false);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new ResizeObserver(() => setTall(element.scrollHeight > 420));
    observer.observe(element.firstElementChild ?? element);
    return () => observer.disconnect();
  }, []);
  return (
    <>
      <div ref={ref} className="crv-clamp" data-clamped={(tall && !open) || undefined}>{children}</div>
      {tall && <button type="button" className="crv-link" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? '收起' : '查看更多'}</button>}
    </>
  );
}

export function Comment({ comment, action, note, tone }: { comment: ForgeComment; action?: ReactNode; note?: string; tone?: string }) {
  return (
    <article className="crv-comment">
      <header>
        <Avatar name={comment.author} />
        <strong>{comment.author}</strong>
        {note && <small data-tone={tone === 'approved' ? 'success' : tone === 'changes_requested' ? 'danger' : 'neutral'}>{note}</small>}
        <When at={comment.at} />
        {action}
        <button type="button" className="crv-icon-btn" title="在 GitHub 打开" aria-label="在 GitHub 打开这条评论" onClick={() => openWebPage(comment.url)}><ExternalLink size={12} /></button>
      </header>
      {comment.body.trim() && <ForgeMarkdown text={comment.body} />}
    </article>
  );
}

export function When({ at }: { at: string }) {
  return <time dateTime={at} title={new Date(at).toLocaleString('zh-CN')}>{timeAgo(at)}</time>;
}

export function Labels({ labels }: { labels: readonly { name: string; color: string | null }[] }) {
  if (!labels.length) return <p className="crv-muted">无标签</p>;
  return (
    <ul className="crv-labels">
      {labels.map((label) => <li key={label.name}><i style={label.color ? { background: label.color } : undefined} aria-hidden="true" />{label.name}</li>)}
    </ul>
  );
}
