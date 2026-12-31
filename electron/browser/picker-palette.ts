// Adapted from Orca 9632b2a32d1, browser-pane/annotate/palette/BrowserAnnotateToolPalette.tsx.
// Copyright (c) 2026 Lovecast Inc. MIT. See THIRD_PARTY_NOTICES.md.
// Serialized in the isolated picker world. No page event can invoke a host action.
export function pickerPalette(root: any, identity: any) {
  const w: any = globalThis,
    doc = w.document;
  const make = (parent: any, css: string) => {
    const el = doc.createElement('div');
    el.style.cssText = css;
    parent.appendChild(el);
    return el;
  };
  const layer = make(root, 'position:fixed;inset:0;pointer-events:none');
  const bar = make(
    root,
    'position:fixed;display:flex;align-items:center;background:#101114;color:#f5f6fa;border:1px solid #ffffff30;border-radius:14px;padding:4px;gap:3px;box-shadow:0 4px 18px #0004;white-space:nowrap;font:500 12px/1 system-ui;user-select:none;pointer-events:none',
  );
  const rows: any[] = [];
  function item(key: string, title: string, d: string) {
    const button = make(
      bar,
      'box-sizing:border-box;display:flex;align-items:center;justify-content:center;gap:5px;height:27px;min-width:23px;border-radius:9px',
    );
    const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    for (const [k, v] of Object.entries({
      viewBox: '0 0 24 24',
      width: '15',
      height: '15',
      stroke: 'currentColor',
      'stroke-width': '1.8',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      fill: 'none',
    }))
      svg.setAttribute(k, v);
    const path = doc.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
    button.appendChild(svg);
    const text = doc.createElement('span');
    text.textContent = title;
    button.appendChild(text);
    rows.push({ key, button, text });
  }
  item('drag', '', 'M9 5h.5M15 5h.5M9 12h.5M15 12h.5M9 19h.5M15 19h.5');
  item('g', '抓取', 'M12 2v5M12 17v5M2 12h5m10 0h5M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0');
  item('a', '注释', 'M3 4h18v13H8l-5 4zM12 7v7m-3-3.5h6');
  item('d', '绘制', 'M3 3l13 5 2 8-2 2-8-2zM3 3l8 8M14 20l6-6');
  item('review', '反馈', 'M4 4h16v16H4zM8 9h8M8 13h6');
  item('copy', '复制', 'M8 8h12v13H8zM15 5V3H3v12h2');
  item('image', '截图', 'M3 7h4l2-3h6l2 3h4v13H3zM16 13a4 4 0 1 1-8 0 4 4 0 1 1 8 0');
  item('notes', '注释', 'M4 5h16v14H4zM8 9h8M8 14h6');
  item('exit', '', 'M6 6l12 12M6 18L18 6');
  let noteCount = 0,
    mode = 'g',
    keys: number[] = [],
    drag: any,
    raf = 0,
    hovered = '';
  const pos = (identity.position ??= { x: 0.5, y: 1 });
  function place() {
    const dx = Math.max(1, w.innerWidth - bar.offsetWidth - 16);
    const dy = Math.max(1, w.innerHeight - bar.offsetHeight - 32);
    bar.style.left = 8 + dx * pos.x + 'px';
    bar.style.top = 16 + dy * pos.y + 'px';
  }
  function paint() {
    for (const { key, button, text } of rows) {
      const compact = w.innerWidth < (mode === 'g' && keys.length ? 495 : 395);
      const hidden =
        (key === 'review' && (!keys.length || mode === 'g' || noteCount > 0)) ||
        ((key === 'copy' || key === 'image') && (!keys.length || mode !== 'g')) ||
        (key === 'notes' && !noteCount);
      button.style.display = hidden ? 'none' : 'flex';
      if (key === 'review') text.textContent = compact ? String(keys.length) : keys.length + ' 个元素';
      if (key === 'notes') text.textContent = compact ? String(noteCount) : noteCount + ' 条注释';
      text.style.display = key === 'notes' || key === 'review' || (!compact && text.textContent) ? 'block' : 'none';
      button.style.padding = compact || !text.textContent ? '0 4px' : '0 9px';
      button.style.background =
        key === mode
          ? '#499ff9'
          : key === hovered
            ? '#38393c'
            : ['review', 'notes', 'copy', 'image'].includes(key)
              ? '#28292c'
              : 'transparent';
      button.style.color = key === mode ? '#07182d' : key === 'drag' ? '#999' : '#f5f6fa';
    }
    place();
  }
  function rects() {
    return keys.map((key) => {
      const el = identity.refs.get(key)?.deref();
      if (!el?.isConnected) return null;
      const r = el.getBoundingClientRect();
      if (
        r.width <= 0 ||
        r.height <= 0 ||
        r.right <= 0 ||
        r.bottom <= 0 ||
        r.left >= w.innerWidth ||
        r.top >= w.innerHeight
      )
        return null;
      return [r.x / w.innerWidth, r.y / w.innerHeight, r.width / w.innerWidth, r.height / w.innerHeight];
    });
  }
  function pin() {
    layer.replaceChildren();
    rects().forEach((r: any, i: number) => {
      if (!r || !r.every(Number.isFinite)) return;
      const el = make(
        layer,
        'position:absolute;box-sizing:border-box;outline:2px solid #3498ff;border-radius:3px;background:#3498ff0a',
      );
      Object.assign(el.style, {
        left: r[0] * w.innerWidth + 'px',
        top: r[1] * w.innerHeight + 'px',
        width: r[2] * w.innerWidth + 'px',
        height: r[3] * w.innerHeight + 'px',
      });
      const n = make(
        el,
        'position:absolute;left:-2px;top:-20px;border-radius:50%;width:17px;height:17px;background:#429eff;color:#081321;text-align:center;font:600 11px/17px system-ui',
      );
      n.textContent = String(i + 1);
      if (r[1] * w.innerHeight < 21) n.style.top = '1px';
    });
  }
  function refresh() {
    if (!raf)
      raf = w.requestAnimationFrame(() => {
        raf = 0;
        pin();
        paint();
      });
  }
  w.addEventListener('resize', refresh);
  w.addEventListener('scroll', refresh, true);
  paint();
  function hit(x: number, y: number, down = false) {
    if (drag && !down) {
      const clamp = (a: number) => Math.min(1, Math.max(0, a));
      pos.x = clamp((x - drag.x - 8) / Math.max(1, w.innerWidth - bar.offsetWidth - 16));
      pos.y = clamp((y - drag.y - 16) / Math.max(1, w.innerHeight - bar.offsetHeight - 32));
      place();
      return 'drag';
    }
    if (down) drag = null;
    const inside = (r: any) => x >= r.left && x < r.right && y >= r.top && y < r.bottom;
    const key =
      bar.style.opacity === '0.12' || !inside(bar.getBoundingClientRect())
        ? ''
        : rows.find((r) => inside(r.button.getBoundingClientRect()))?.key || 'drag';
    if (hovered !== key) {
      hovered = key;
      paint();
    }
    if (down && key === 'drag') drag = { x: x - bar.offsetLeft, y: y - bar.offsetTop };
    return key;
  }
  return {
    hit,
    rects,
    end: () => {
      if (drag && Math.abs(pos.x - 0.5) < 0.04) {
        pos.x = 0.5;
        place();
      }
      drag = null;
    },
    fade: (alt: number) => {
      bar.style.opacity = alt ? '0.12' : '1';
    },
    sync: (note: number, count: number, ...ids: number[]) => {
      noteCount = count;
      keys = ids;
      mode = note ? 'a' : 'g';
      pin();
      paint();
    },
    hide: (hidden: boolean) => {
      layer.style.visibility = bar.style.visibility = hidden ? 'hidden' : 'visible';
    },
    dispose: () => {
      w.cancelAnimationFrame(raf);
      w.removeEventListener('resize', refresh);
      w.removeEventListener('scroll', refresh, true);
    },
  };
}
