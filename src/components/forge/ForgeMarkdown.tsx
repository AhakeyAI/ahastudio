import { memo, type ReactNode } from 'react';
import Markdown, { type Components, type Options } from 'react-markdown';
import remarkGfm from 'remark-gfm';

const isWebUrl = (url: string | undefined): url is string => /^https?:\/\//i.test(url ?? '');

/** Opens a web page in the system browser, where the person is signed in to GitHub. Anything else is ignored: `openLink` would treat it as a local file. */
export function openWebPage(url: string | null | undefined): void {
  if (url && isWebUrl(url)) void window.vibeMeet.shellPty.openLink?.({ target: url, system: true });
}

export function WebLink({ url, className, children }: { url: string | null | undefined; className?: string; children?: ReactNode }) {
  if (!url || !isWebUrl(url)) return <span className={className}>{children}</span>;
  return (
    <a href={url} className={className} title={url} onClick={(event) => { event.preventDefault(); openWebPage(url); }}>{children}</a>
  );
}

const COMPONENTS: Components = {
  a: ({ href, children }) => <WebLink url={href}>{children}</WebLink>,
  // Remote images are blocked by the page's CSP and would tell their host who is reading.
  img: ({ src, alt }) => <WebLink url={typeof src === 'string' ? src : null}>[图片{alt ? `：${alt}` : ''}]</WebLink>,
};
const PLUGINS: Options['remarkPlugins'] = [[remarkGfm, { singleTilde: false }]];

/** Text written on GitHub by anyone: no raw HTML, no images, and links that only ever open the browser. */
export const ForgeMarkdown = memo(function ForgeMarkdown({ text }: { text: string }) {
  return (
    <div className="crv-md">
      <Markdown remarkPlugins={PLUGINS} components={COMPONENTS} urlTransform={(url) => (isWebUrl(url) ? url : '')} skipHtml>{text}</Markdown>
    </div>
  );
});
