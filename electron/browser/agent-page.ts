// Cursor glyph and pulse adapted from Orca 9632b2a32d1, browser-pane/agent-cursor/agent-cursor-glyph.tsx and agent-cursor-elements.ts.
// Copyright (c) 2026 Lovecast Inc. MIT. See THIRD_PARTY_NOTICES.md.
// Serialized into an isolated world. Only the fixed actions below are exposed to the host.
export function agentPage(request: any) {
  const win: any = globalThis;
  const doc = win.document;
  if (win.location.href !== request.url) return null;
  const scanKey = '__ahaLocalControls';
  // A closed, noninteractive layer, suppressed for actual MCP screenshots.
  function cursor() {
    if (win.__ahaPointer?.host.isConnected) return win.__ahaPointer;
    const host = doc.createElement('div');
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText =
      'all:initial!important;position:fixed!important;inset:0!important;z-index:2147483647!important;pointer-events:none!important';
    const root = host.attachShadow({ mode: 'closed' });
    const glow = doc.createElement('div'),
      ring = doc.createElement('div');
    glow.style.cssText = 'position:absolute;inset:0;box-shadow:inset 0 0 0 2px #388cfa8c,inset 0 0 27px #378bff52';
    ring.style.cssText =
      'position:absolute;width:32px;height:32px;border-radius:50%;background:#368aff66;border:2px solid #2986ff;opacity:0';
    const reduced = win.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!reduced)
      glow.animate([{ opacity: 0.55 }, { opacity: 1 }], {
        duration: 1200,
        iterations: Infinity,
        direction: 'alternate',
      });
    const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 22 24');
    svg.style.cssText = 'position:absolute;width:22px;height:24px;filter:drop-shadow(0 2px 2px #0006);display:none';
    const path = doc.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute(
      'd',
      'M3 2.6v16.1c0 .6.7.9 1.1.5l3.9-3.6 2.5 5.8c.2.4.6.6 1 .4l2.4-1c.4-.2.6-.6.4-1l-2.5-5.7 5.3-.3c.6 0 .9-.8.4-1.2L4.1 2.1C3.6 1.7 3 2 3 2.6Z',
    );
    path.setAttribute('fill', '#328bff');
    path.setAttribute('stroke', 'white');
    path.setAttribute('stroke-width', '1.7');
    svg.appendChild(path);
    root.append(glow, ring, svg);
    doc.documentElement.appendChild(host);
    return (win.__ahaPointer = { host, svg, ring, reduced });
  }
  const pointer = cursor();
  if (request.action === 'scroll') pointer.svg.style.display = 'none';
  const sensitive =
    /(?:passw|token|auth|secret|pin\b|cookie|credit|card|one-time|otp|cc-|密码|口令|验证码|密钥|支付)/i;
  const privateArea =
    '[contenteditable], [data-private], [data-sensitive], [aria-hidden="true" i], [hidden], [inert]';
  const visible = (el: any) => {
    const r = el.getBoundingClientRect();
    if (
      r.width < 1 ||
      r.height < 1 ||
      r.right <= 0 ||
      r.bottom <= 0 ||
      r.left >= win.innerWidth ||
      r.top >= win.innerHeight ||
      el.closest(privateArea)
    )
      return false;
    return el.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true });
  };
  const visibleText = (node: any) => {
    const parent = node.parentElement;
    const value = node.data.slice(0, 512).trim();
    if (
      !value ||
      !parent ||
      parent.closest('script,style,noscript,textarea,select,option,input,template,iframe') ||
      !visible(parent)
    )
      return '';
    const range = doc.createRange();
    range.selectNodeContents(node);
    const r = range.getBoundingClientRect();
    return r.width && r.height && r.right > 0 && r.left < win.innerWidth && r.bottom > 0 && r.top < win.innerHeight
      ? value
      : '';
  };
  // A button's innerText can also contain private or transparent descendants.
  const controlLabel = (el: any) => {
    let label = el.getAttribute('aria-label') || el.placeholder || '';
    if (!label && el.matches('button')) {
      const walker = doc.createTreeWalker(el, 4);
      for (let i = 0; i < 100 && label.length < 128; i++) {
        const node = walker.nextNode();
        if (!node) break;
        const part = visibleText(node);
        if (part) label += (label ? ' ' : '') + part;
      }
    }
    return String(label || el.name || '')
      .trim()
      .slice(0, 128);
  };
  const control = (el: any) => {
    if (
      !el.isConnected ||
      !visible(el) ||
      el.matches(':disabled,[aria-disabled=true]') ||
      el.closest('a, [download]')
    )
      return '';
    if (el.matches('button') && (!el.form || el.type === 'button') && !el.hasAttribute('popovertarget'))
      return 'click';
    if (el.matches('input[type=checkbox],input[type=radio]')) return 'click';
    if (
      (el.matches('textarea') || (el.matches('input') && ['search', 'text'].includes(el.type))) &&
      !el.readOnly &&
      !sensitive.test([el.id, el.name, el.autocomplete, el.placeholder, el.getAttribute('aria-label')].join(' ')) &&
      !Array.from(el.labels || []).some((label: any) => sensitive.test(label.textContent))
    )
      return 'fill';
    return '';
  };
  if (request.action === 'read') {
    const refs: any[] = [];
    const controls: any[] = [];
    const text: string[] = [];
    const walker = doc.createTreeWalker(doc.body || doc.documentElement, 5);
    let node: any;
    let size = 0;
    for (let i = 0; i < 5000 && (node = walker.nextNode()); i++) {
      if (node.nodeType === 3) {
        if (size >= 6000 || text.length >= 150) continue;
        const value = visibleText(node);
        if (!value) continue;
        text.push(value);
        size += value.length;
      } else if (refs.length < 100 && node.matches('button,input,textarea')) {
        const action = control(node);
        if (!action) continue;
        const label = controlLabel(node);
        refs.push({ node, action, label });
        controls.push({ ref: refs.length, action, label, tag: node.localName });
      }
    }
    win[scanKey] = { scan: request.scan, refs };
    return { text, controls, width: win.innerWidth, height: win.innerHeight };
  }
  if (request.action === 'scroll') {
    win[scanKey] = null;
    win.scrollBy({ top: request.dy, behavior: 'instant' });
    return true;
  }
  const scan = win[scanKey];
  win[scanKey] = null;
  const target = scan?.scan === request.scan && scan.refs[request.ref - 1];
  if (!target || target.action !== request.action) return false;
  const el = target.node;
  if (control(el) !== request.action || controlLabel(el) !== target.label) return false;
  const box = el.getBoundingClientRect();
  const hit = doc.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  if (!hit || !el.contains(hit) || hit.closest('a,[download],[data-private],[data-sensitive]')) return false;
  const { svg, ring, reduced } = pointer;
  const x = box.left + box.width / 2,
    y = box.top + box.height / 2;
  const next = 'translate(' + (x - 3) + 'px,' + (y - 2) + 'px)';
  if (!reduced)
    svg.animate(
      [{ transform: svg.style.transform || 'translate(' + x + 'px,' + (y + 30) + 'px)' }, { transform: next }],
      { duration: 175, easing: 'ease-out' },
    );
  svg.style.transform = next;
  svg.style.display = 'block';
  ring.style.left = x - 18 + 'px';
  ring.style.top = y - 18 + 'px';
  ring.animate(
    [
      { opacity: 0.9, scale: reduced ? 1 : 0.3 },
      { opacity: 0, scale: reduced ? 1 : 1.55 },
    ],
    { duration: 450, delay: reduced ? 0 : 150 },
  );
  if (request.action === 'click') el.click();
  else if (request.action === 'fill') {
    el.value = request.text;
    el.dispatchEvent(new win.Event('input', { bubbles: true }));
    el.dispatchEvent(new win.Event('change', { bubbles: true }));
  } else return false;
  return true;
}
