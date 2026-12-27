// Evaluated only in a private Chromium world. All coordinates are CSS pixels.
function installArtifactProbe(captureMessage) {
  if (globalThis.ahaFocus) return;
  const selector =
    '[data-aha-key],button,a[href],input,select,textarea,[role="button"],.wl-title,.wl-subtitle';
  const box = (el) => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return { x, y, width, height };
  };
  const visible = (el) => el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  const encloses = (outer, inner) =>
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height;
  // Range rectangles describe layout even when CSS clips away the entire run.
  // Omit ambiguous text from the label only. The user's crop is independent.
  function clipped(el) {
    for (let ancestor = el; ancestor; ancestor = ancestor.parentElement) {
      const style = getComputedStyle(ancestor);
      if (style.clipPath !== 'none' || style.clip !== 'auto' || style.maskImage !== 'none') return true;
    }
    return false;
  }
  function labelText(el, crop) {
    if (!el || el.matches('input,textarea,select,option,section,main,body,html') || !visible(el)) return '';
    if (el.children.length && !el.matches(selector) && !el.matches('.wl-action-title')) return '';
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const bounds = box(el);
    const range = document.createRange();
    let text = '';
    for (let node = walker.nextNode(); node && text.length < 70; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!node.data.trim() || parent.closest('input,textarea,select,option,script,style')) continue;
      if (!visible(parent) || clipped(parent)) continue;
      range.selectNodeContents(node);
      // Do not append the whole text node just because one line is inside.
      const fragments = [...range.getClientRects()].filter((r) => r.width && r.height);
      if (
        fragments.length &&
        fragments.every(
          (r) =>
            encloses(bounds, r) &&
            encloses(crop, r) &&
            document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === parent,
        )
      )
        text += node.data.trim().slice(0, 70) + ' ';
    }
    return text;
  }
  const name = (el, crop = box(el)) => {
    if (clipped(el)) return el.tagName;
    const whole = encloses(crop, box(el));
    const title = el.matches(selector) && el.querySelector('.wl-action-title');
    const candidates = [
      whole && el.dataset.ahaKey,
      title && labelText(title, crop),
      whole && el.getAttribute('aria-label'),
      whole && el.alt,
      whole && el.placeholder,
      el.children.length <= 4 && labelText(el, crop),
      el.tagName,
    ];
    for (const value of candidates) {
      const label = typeof value === 'string' && value.trim().replace(/[\x00-\x1f]+/g, ' ');
      if (label) return label.slice(0, 70);
    }
  };
  const selectedState = (el) => {
    const value = el.getAttribute('aria-selected');
    return value === 'true' || value === 'false' ? value : null;
  };
  const path = (el) => {
    const indices = [];
    while (el?.parentElement) {
      indices.push(Array.prototype.indexOf.call(el.parentElement.children, el));
      el = el.parentElement;
    }
    return indices.reverse();
  };
  const fromPath = (steps) => steps.reduce((el, i) => el?.children[i], document.documentElement);
  const semantic = (el) => [el.tagName, name(el)].join(':');
  // Build a single lookup for this operation instead of scanning every control per target.
  function controls() {
    const index = new Map();
    for (const el of document.querySelectorAll(selector)) {
      if (!el.clientWidth || !visible(el)) continue;
      const id = semantic(el);
      index.set(id, index.has(id) ? null : el);
    }
    return index;
  }
  const find = (id, index) => {
    if (id.startsWith('[')) {
      const [indices, expected] = JSON.parse(id);
      const el = fromPath(indices);
      return el && (el.tagName === expected || semantic(el) === expected) ? el : null;
    }
    return (index ?? controls()).get(id);
  };
  const contains = (r, x, y) => x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height;
  const rectangle = (a, b) => ({
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(b.x - a.x),
    height: Math.abs(b.y - a.y),
  });
  const point = (e) => ({
    x: Math.max(0, Math.min(e.clientX, innerWidth)),
    y: Math.max(0, Math.min(e.clientY, innerHeight)),
  });
  const hit = (p) => {
    const el = document.elementFromPoint(p.x, p.y);
    return el?.closest(selector) || el;
  };
  // Test the visible paint stack, excluding the page behind a modal or popover.
  function regionTargets(r) {
    const targets = new Set();
    for (const el of document.querySelectorAll('body *')) {
      const control = el.closest(selector);
      if (control && el !== control) continue;
      const b = box(el);
      const x = b.x + b.width / 2,
        y = b.y + b.height / 2;
      if (!b.width || !b.height || !contains(r, x, y) || !visible(el)) continue;
      if (
        !control &&
        !el.matches('img,canvas,svg,video') &&
        ![...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.data.trim())
      )
        continue;
      const top = document.elementFromPoint(x, y);
      if (top && el.contains(top)) targets.add(el);
      if (targets.size === 24) break;
    }
    // Small selections and non-text surfaces (including blank space) still have a DOM owner.
    if (!targets.size) {
      const center = hit({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
      targets.add(center && visible(center) ? center : document.documentElement);
    }
    return [...targets];
  }
  const previousCursor = document.documentElement.style.cursor;
  let mode = 'operate',
    start,
    result,
    focus,
    guardUntil = 0,
    highlighted;
  const layer = document.createElement('div');
  layer.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none';
  const root = layer.attachShadow({ mode: 'closed' });
  let revision = 0;
  const mark = document.createElement('div');
  mark.style.cssText = 'position:absolute;border-radius:7px;pointer-events:none';
  const badge = document.createElement('span');
  badge.style.cssText =
    'position:absolute;white-space:nowrap;border-radius:9px;background:#116a56;color:white;font:600 12px sans-serif;padding:4px 8px';
  root.append(mark, badge);
  let redrawFrame;
  let observer;
  function scheduleRedraw() {
    if (!highlighted || redrawFrame !== undefined) return;
    redrawFrame = requestAnimationFrame(() => {
      redrawFrame = undefined;
      redraw();
    });
  }
  function clear() {
    highlighted = null;
    observer?.disconnect();
    observer = undefined;
    if (redrawFrame !== undefined) cancelAnimationFrame(redrawFrame);
    redrawFrame = undefined;
    window.removeEventListener('scroll', scheduleRedraw, true);
    window.removeEventListener('resize', scheduleRedraw);
    window.visualViewport?.removeEventListener('resize', scheduleRedraw);
    window.removeEventListener('pagehide', clear);
    badge.hidden = true;
    layer.remove();
  }
  function draw(r, color = '#5261ef') {
    if (!layer.isConnected) document.documentElement.append(layer);
    Object.assign(mark.style, {
      left: r.x + 'px',
      top: r.y + 'px',
      width: r.width + 'px',
      height: r.height + 'px',
      background: color + '20',
      boxShadow: '0 0 0 2px ' + color + ',0 0 0 6px ' + color + '25',
    });
  }
  function locate(f, id) {
    const selected = id && id !== 'selection' ? f.items.find((i) => i.id === id) : null;
    if (id && id !== 'selection' && !selected) return;
    const el = find(selected?.key || f.anchor);
    if (!el) return;
    const r = box(el);
    if (selected || !f.offset) return { el, r };
    const crop = { ...f.offset, x: r.x + f.offset.x, y: r.y + f.offset.y };
    // Locating this selection again (including an agent badge) must not
    // restore its pre-reflow width or mutate the saved capture rectangle.
    if (highlighted?.selection === f && highlighted.el === el && highlighted.fit) {
      crop.width = highlighted.r.width + r.width - highlighted.base.width;
      crop.height = highlighted.r.height + r.height - highlighted.base.height;
    }
    return { el, r: crop };
  }
  // Follow the selected element on scroll. If a framework replaces it, keep
  // the original document position until clear, re-selection or navigation.
  function redraw() {
    if (!highlighted) return;
    const { el, base, r, left, top, agent } = highlighted;
    const current = el?.isConnected ? box(el) : null;
    const x = r.x + (current ? current.x - base.x : left - scrollX);
    const y = r.y + (current ? current.y - base.y : top - scrollY);
    // Preserve the dragged margins around a single enclosed target. A
    // partial or multi-element crop keeps its own independent dimensions.
    const fit = current && highlighted.fit;
    const width = fit ? r.width + current.width - base.width : r.width;
    const height = fit ? r.height + current.height - base.height : r.height;
    draw({ x, y, width, height }, agent ? '#009372' : '#5261ef');
    badge.style.left = Math.max(0, Math.min(innerWidth - 75, x)) + 'px';
    badge.style.top = Math.max(0, Math.min(innerHeight - 26, y > 26 ? y - 25 : y + 4)) + 'px';
  }
  function highlight(f, id, agent, name) {
    const whole = !id || id === 'selection';
    const found = locate(f, id);
    if (!found && !whole) return false;
    const el = found?.el;
    let r = whole && !highlighted ? f.r : (found?.r ?? f.r);
    if (el && (r.y < 0 || r.y + r.height > innerHeight || r.x < 0 || r.x + r.width > innerWidth)) {
      el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      r = locate(f, id)?.r ?? r;
    }
    const base = el && box(el);
    const fit = base && (!whole || f.items.length === 1) && encloses(r, base);
    clear();
    highlighted = { el, base, fit, r, left: scrollX, top: scrollY, agent, selection: whole && f };
    window.addEventListener('scroll', scheduleRedraw, true);
    window.addEventListener('resize', scheduleRedraw);
    window.visualViewport?.addEventListener('resize', scheduleRedraw);
    window.addEventListener('pagehide', clear);
    observer = new ResizeObserver(scheduleRedraw);
    observer.observe(document.documentElement);
    if (el) observer.observe(el);
    badge.hidden = !agent || !name;
    badge.textContent = badge.hidden ? '' : '↖ ' + name;
    redraw();
    return true;
  }
  function pick(p) {
    const r = rectangle(start, p);
    if (r.width < 10 || r.height < 10) return { error: '请拖出一个更大的选区' };
    const targets = regionTargets(r);
    const anchor = targets[0];
    const b = box(anchor);
    return describe(targets, r, mode, { ...r, x: r.x - b.x, y: r.y - b.y });
  }
  // Both new selections and recalls derive every outbound key from the current crop.
  function describe(targets, r, kind, offset, index = controls()) {
    const items = targets.map((el, i) => {
      const rect = box(el);
      const label = name(el, r);
      const id = encloses(r, rect) && label !== el.tagName ? el.tagName + ':' + label : el.tagName;
      const steps = path(el);
      return {
        id: 't' + i,
        key: index.get(id) === el ? id : JSON.stringify([steps, id]),
        label,
        path: steps,
        role: (el.getAttribute('role')?.trim() || el.tagName).slice(0, 80),
        classes: [...el.classList].filter((value) => value.length <= 256).slice(0, 8),
        selected: selectedState(el),
        x: Math.round(rect.x - r.x),
        y: Math.round(rect.y - r.y),
      };
    });
    return {
      kind,
      label:
        items
          .slice(0, 5)
          .map((i) => i.label)
          .join(' · ') + (items.length > 5 ? ' …' : ''),
      items,
      anchor: items[0].key,
      offset,
      r,
    };
  }
  function setMode(next) {
    clear();
    start = null;
    mode = next;
    document.documentElement.style.cursor = mode === 'operate' ? previousCursor : 'crosshair';
  }
  function finish(value) {
    result = value;
    focus = value.items ? value : null;
    if (focus) revision++;
    setMode('operate');
  }
  function intercept(e) {
    if (!e.isTrusted) return;
    if (
      mode === 'operate' &&
      (performance.now() > guardUntil ||
        !['click', 'auxclick', 'dblclick', 'mouseup', 'contextmenu'].includes(e.type))
    )
      return;
    e.stopImmediatePropagation();
    if (e.cancelable) e.preventDefault();
    if (mode === 'operate') return;
    if (e.type === 'pointerdown' && e.button === 0) start = point(e);
    if (e.type === 'pointermove' && start) draw(rectangle(start, point(e)));
    if (e.type === 'pointerup' && start && e.button === 0) {
      guardUntil = performance.now() + 350;
      try {
        finish(pick(point(e)));
      } catch {
        finish({ error: captureMessage });
      }
    }
  }
  for (const type of [
    'pointerdown',
    'mousedown',
    'pointermove',
    'mousemove',
    'pointerup',
    'mouseup',
    'click',
    'auxclick',
    'dblclick',
    'dragstart',
    'contextmenu',
  ])
    window.addEventListener(type, intercept, { capture: true, passive: false });
  window.addEventListener(
    'keydown',
    (e) => {
      if (mode === 'operate') return;
      e.stopImmediatePropagation();
      e.preventDefault();
      if (e.key === 'Escape') finish({ cancelled: true });
    },
    true,
  );
  globalThis.ahaFocus = (op, data) => {
    if (op === 'ready') return !!document.body;
    if (op === 'mode') {
      result = null;
      setMode(data);
      return true;
    }
    if (op === 'poll') {
      const value = result;
      result = null;
      return value ?? null;
    }
    if (op === 'clear') {
      result = null;
      focus = null;
      setMode('operate');
      return true;
    }
    if (op === 'resolve') {
      const current = locate(data);
      if (!current) return null;
      const r = current.r;
      if (r.y < 0 || r.y + r.height > innerHeight)
        current.el.scrollIntoView({ block: 'center', behavior: 'instant' });
      const updated = locate(data);
      if (!updated) return null;
      const targets = [];
      const index = controls();
      for (const item of data.items) {
        const el = find(item.key, index);
        if (!el || !visible(el)) return null;
        const b = box(el);
        const x = b.x + b.width / 2,
          y = b.y + b.height / 2;
        if (!el.contains(document.elementFromPoint(x, y))) return null;
        if (data.offset && !contains(updated.r, x, y) && data.items.length > 1) return null;
        targets.push(el);
      }
      revision++;
      focus = describe(targets, updated.r, data.kind, data.offset, index);
      return focus;
    }
    if (op === 'valid') return !!focus;
    if (op === 'highlight') return !!focus && highlight(focus, data.id, data.agent, data.name);
    if (op === 'measure') {
      const viewport = { width: innerWidth, height: innerHeight };
      const r = focus?.r;
      if (!r) return null;
      const visible = r.x >= 0 && r.y >= 0 && r.x + r.width <= innerWidth && r.y + r.height <= innerHeight;
      return { r, viewport, visible, revision };
    }
    if (op === 'scroll') return { left: scrollX, top: scrollY };
    if (op === 'scrollTo') {
      window.scrollTo(data);
      return true;
    }
  };
}
