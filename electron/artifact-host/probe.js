// Evaluated only in a private Chromium world. All coordinates are CSS pixels.
function installArtifactProbe(captureMessage) {
  if (globalThis.ahaFocus) return;
  const interactive = 'button,a[href],input,select,textarea,[role="button"]';
  const selector = interactive + ',[data-aha-key],.wl-title,.wl-subtitle';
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
        fragments.every((r) => encloses(bounds, r) && encloses(crop, r) && painted(parent, r, true))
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
      if (!el.getClientRects().length || !visible(el)) continue;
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
  const media = 'img,canvas,svg,video,iframe,object,embed';
  const viewport = () => {
    const v = window.visualViewport;
    return {
      x: v?.offsetLeft ?? 0,
      y: v?.offsetTop ?? 0,
      width: v?.width ?? innerWidth,
      height: v?.height ?? innerHeight,
    };
  };
  function intersection(a, b) {
    const x = Math.max(a.x, b.x),
      y = Math.max(a.y, b.y);
    const width = Math.min(a.x + a.width, b.x + b.width) - x;
    const height = Math.min(a.y + a.height, b.y + b.height) - y;
    if (width > 0 && height > 0) return { x, y, width, height };
  }
  function union(a, b) {
    if (!a) return b;
    const x = Math.min(a.x, b.x),
      y = Math.min(a.y, b.y);
    return {
      x,
      y,
      width: Math.max(a.x + a.width, b.x + b.width) - x,
      height: Math.max(a.y + a.height, b.y + b.height) - y,
    };
  }
  // Ask Chromium for paint order, including pointer-transparent text and covers.
  // Restore normal input synchronously, before any page event or capture.
  const hitRules = new CSSStyleSheet();
  hitRules.replaceSync('*,::before,::after { pointer-events:auto !important }');
  const pseudoOnly = new CSSStyleSheet();
  pseudoOnly.replaceSync('* { pointer-events:none !important }');
  function withHits(read, rules = hitRules) {
    document.adoptedStyleSheets.push(rules);
    try {
      return read();
    } finally {
      document.adoptedStyleSheets.pop();
    }
  }
  // A sibling pseudo hits its owner. Look through a single empty decoration
  // only outside the owner's own boxes and inside the pseudo's border.
  const pseudoInterior = new CSSStyleSheet();
  pseudoInterior.replaceSync('::before,::after { clip-path:padding-box !important }');
  function transparentPseudoAt(el, x, y) {
    if ([...el.getClientRects()].some((r) => contains(r, x, y))) return false;
    const boxes = ['::before', '::after']
      .map((p) => getComputedStyle(el, p))
      .filter((s) => s.content !== 'none');
    if (boxes.length !== 1) return false;
    const [style] = boxes;
    if (
      style.content !== '""' ||
      (!/^rgba\(.*, 0\)$/.test(style.backgroundColor) && !style.backgroundColor.endsWith(' / 0)')) ||
      style.backgroundImage !== 'none' ||
      style.boxShadow !== 'none'
    )
      return false;
    return (
      style.borderWidth === '0px' ||
      withHits(() => document.elementsFromPoint(x, y).includes(el), pseudoInterior)
    );
  }
  function painted(el, r, exact = false) {
    const x = r.x + r.width / 2,
      y = r.y + r.height / 2;
    for (const hit of document.elementsFromPoint(x, y)) {
      if (!exact && el.contains(hit)) return true;
      if (!hit.contains(el)) {
        if (transparentPseudoAt(hit, x, y)) continue;
        return false;
      }
      // Generated boxes hit their owner. For a painted pseudo on the text
      // carrier itself, check whether that box actually crosses the sample.
      for (const pseudo of ['::before', '::after']) {
        const style = getComputedStyle(hit, pseudo);
        if (style.content === 'none' || style.opacity !== '1') continue;
        // Chromium serializes translucent colors as rgba. A masked sheen over
        // a transparent background also leaves the underlying title visible.
        if (
          style.backgroundColor.startsWith('rgba(') &&
          (style.backgroundImage === 'none' || style.maskImage !== 'none')
        )
          continue;
        if (hit !== el || withHits(() => document.elementsFromPoint(x, y).includes(el), pseudoOnly))
          return false;
      }
      if (hit === el) return true;
    }
    return false;
  }
  // A small identity check for historical node indices. Never serialize the text itself.
  function fingerprint(value) {
    let result = 2166136261;
    for (let i = 0; i < value.length; i++) result = Math.imul(result ^ value.charCodeAt(i), 16777619) >>> 0;
    return result;
  }
  // Split only crossing fragments. This also handles bidi, wrapped lines and multiple
  // disjoint pieces of a single Text node without measuring every glyph on the page.
  function textRuns(node, crop, limit) {
    const range = document.createRange();
    const runs = [];
    function visit(start, end) {
      if (runs.length >= limit || end <= start) return;
      range.setStart(node, start);
      range.setEnd(node, end);
      const rects = [...range.getClientRects()].filter((r) => r.width && r.height);
      if (!rects.some((r) => intersection(r, crop))) return;
      let mid = (start + end) >>> 1;
      if (mid > start && /[\uDC00-\uDFFF]/.test(node.data[mid])) mid--;
      if (mid > start && !rects.every((r) => encloses(crop, r))) {
        visit(start, mid);
        visit(mid, end);
        return;
      }
      if (
        !rects.some(
          (r) =>
            contains(crop, r.x + r.width / 2, r.y + r.height / 2) && painted(node.parentElement, r, true),
        )
      )
        return;
      const last = runs.at(-1);
      if (last?.end === start) last.end = end;
      else runs.push({ node, start, end });
    }
    visit(0, node.length);
    return runs.filter((run) => node.substringData(run.start, run.end - run.start).trim());
  }
  function relativeRect(area, b) {
    return {
      x: (area.x - b.x) / b.width,
      y: (area.y - b.y) / b.height,
      width: area.width / b.width,
      height: area.height / b.height,
    };
  }
  function spaceBox(el) {
    if (el !== document.documentElement) return box(el);
    return { x: -scrollX, y: -scrollY, width: el.scrollWidth, height: el.scrollHeight };
  }
  function regionTargets(crop) {
    const leaves = new Map();
    const partials = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        // The whole semantic control already owns its label, icon and hit area.
        const owner = leaves.get(node.parentElement);
        if (owner && !owner.runs) return NodeFilter.FILTER_REJECT;
        if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
        if (node.matches('script,style,template,option,noscript')) return NodeFilter.FILTER_REJECT;
        return node.matches(selector + ',' + media) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      },
    });
    let remaining = 96;
    for (let node = walker.nextNode(); node && leaves.size < 24 && remaining; node = walker.nextNode()) {
      if (node.nodeType === Node.ELEMENT_NODE) {
        const b = box(node);
        const area = intersection(crop, b);
        if (!area || !visible(node) || !painted(node, area)) continue;
        const control = node.matches(interactive);
        const surface = node.matches(media);
        if (!control && !surface && (node.children.length || partials.some(({ el }) => el.contains(node))))
          continue;
        if (encloses(crop, b)) {
          leaves.set(node, { el: node });
        } else if (surface || control) {
          // Keep the part actually inside the drag, even for a sliver of a neighbouring image.
          const leaf = { el: node, part: relativeRect(area, b) };
          // Prefer selected characters inside a partial link or button. Keep its
          // local intersection only if walking the subtree finds no target.
          if (surface || node.matches('input,textarea,select')) leaves.set(node, leaf);
          else if (partials.length < 24) partials.push(leaf);
        }
        continue;
      }
      const el = node.parentElement;
      if (!node.data.trim() || !visible(el)) continue;
      const runs = textRuns(node, crop, remaining);
      if (!runs.length) continue;
      const leaf = leaves.get(el) ?? { el, runs: [] };
      leaf.runs.push(...runs);
      leaves.set(el, leaf);
      remaining -= runs.length;
    }
    for (const leaf of partials.reverse()) {
      if (![...leaves.keys()].some((el) => leaf.el.contains(el))) leaves.set(leaf.el, leaf);
    }
    if (leaves.size) return [...leaves.values()].slice(0, 24);
    // Only whitespace uses proportional coordinates. Start with the innermost
    // painted container at the drag centre and climb past zero-sized owners.
    let el = document.elementFromPoint(crop.x + crop.width / 2, crop.y + crop.height / 2);
    while (el) {
      const bounds = box(el);
      if (visible(el) && bounds.width >= crop.width / 2 && bounds.height >= crop.height / 2) break;
      el = el.parentElement;
    }
    el ??= document.documentElement;
    return [{ el, space: relativeRect(crop, spaceBox(el)) }];
  }
  function runStamp({ node, start, end }) {
    return fingerprint(node.substringData(start, end - start));
  }
  function elementStamp(el) {
    return fingerprint(
      [
        el.tagName,
        el.id,
        el.getAttribute('role'),
        el.getAttribute('data-aha-key'),
        el.getAttribute('src'),
        el.getAttribute('href'),
      ].join('\n'),
    );
  }
  function serialize({ el, runs, space, part }) {
    if (space) return { kind: 'space', rect: space, stamp: elementStamp(el) };
    if (!runs) return { kind: 'element', stamp: elementStamp(el), ...(part && { part }) };
    return {
      kind: 'text',
      runs: runs.map((run) => ({
        child: Array.prototype.indexOf.call(el.childNodes, run.node),
        start: run.start,
        end: run.end,
        stamp: runStamp(run),
      })),
    };
  }
  function restore(el, leaf) {
    if (leaf.kind !== 'text' && leaf.stamp !== elementStamp(el)) return;
    if (leaf.kind === 'space') return { el, space: leaf.rect };
    if (leaf.kind === 'element') return { el, part: leaf.part };
    const runs = [];
    for (const { child, start, end, stamp } of leaf.runs) {
      const node = el.childNodes[child];
      if (node?.nodeType !== Node.TEXT_NODE || end > node.length) return;
      const run = { node, start, end };
      if (runStamp(run) !== stamp) return;
      runs.push(run);
    }
    return { el, runs };
  }
  function fragments({ el, runs, space, part }) {
    if (!el.isConnected || !visible(el)) return [];
    if (space || part) {
      const b = space ? spaceBox(el) : box(el);
      const local = space || part;
      const r = {
        x: b.x + local.x * b.width,
        y: b.y + local.y * b.height,
        width: local.width * b.width,
        height: local.height * b.height,
      };
      return space ? [r] : [...el.getClientRects()].map((rect) => intersection(rect, r)).filter(Boolean);
    }
    if (!runs) return [...el.getClientRects()];
    const range = document.createRange();
    const rects = [];
    for (const { node, start, end } of runs) {
      if (node.parentElement !== el || end > node.length) continue;
      range.setStart(node, start);
      range.setEnd(node, end);
      rects.push(...range.getClientRects());
    }
    return rects;
  }
  function boundsOf(leaves, checkPaint = false) {
    let bounds, first;
    for (const leaf of leaves) {
      for (const rect of fragments(leaf)) {
        if (!rect.width || !rect.height) continue;
        if (checkPaint) {
          const part = intersection(rect, viewport());
          if (!part || !painted(leaf.el, part, !!leaf.runs)) continue;
        }
        first ??= leaf.el;
        bounds = union(bounds, rect);
      }
    }
    if (bounds) return { el: first, r: bounds };
  }
  function margins(crop, b) {
    return [
      b.x - crop.x,
      b.y - crop.y,
      crop.x + crop.width - b.x - b.width,
      crop.y + crop.height - b.y - b.height,
    ].map((n) => Math.max(0, Math.min(8, n)));
  }
  function offsetRect(el, offset) {
    const b = box(el);
    return offset ? { ...offset, x: b.x + offset.x, y: b.y + offset.y } : b;
  }
  function locate(leaves, padding, checkPaint = false, offset) {
    // Legacy offsets already encode the full crop. Do not fit it to rediscovered targets.
    if (offset) {
      const { el } = leaves[0];
      if (!el.isConnected || !visible(el) || (checkPaint && !boundsOf(leaves, true))) return;
      return { el, r: offsetRect(el, offset) };
    }
    const found = boundsOf(leaves, checkPaint);
    if (!found || !padding) return found;
    const { el, r } = found;
    const [left, top, right, bottom] = padding;
    return {
      el,
      r: { x: r.x - left, y: r.y - top, width: r.width + left + right, height: r.height + top + bottom },
    };
  }
  function reveal(leaves, padding) {
    const found = locate(leaves, padding);
    if (found && !intersection(found.r, viewport()))
      found.el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    const current = locate(leaves, padding, true);
    const r = current && intersection(current.r, viewport());
    if (r && leaves[0].space) {
      const [owner] = regionTargets(r);
      if (!owner.space || owner.el !== leaves[0].el) return;
    }
    return r;
  }
  const previousCursor = document.documentElement.style.cursor;
  let mode = 'operate',
    start,
    result,
    focus,
    suspended,
    live = [],
    guardUntil = 0,
    highlighted;
  const layer = document.createElement('div');
  layer.style.cssText =
    'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none!important;overflow:hidden';
  const root = layer.attachShadow({ mode: 'closed' });
  let revision = 0;
  const mark = document.createElement('div');
  mark.style.cssText = 'position:absolute;border-radius:7px;pointer-events:none';
  const badge = document.createElement('span');
  badge.style.cssText =
    'position:absolute;white-space:nowrap;border-radius:9px;background:#116a56;color:white;font:600 12px sans-serif;padding:4px 8px';
  root.append(mark, badge);
  let redrawFrame;
  let observer, mutations;
  const motionEvents = [
    'transitionstart',
    'transitionend',
    'transitioncancel',
    'animationstart',
    'animationend',
    'animationcancel',
  ];
  function trackMotion(el) {
    // Position-only transitions need frames even when ResizeObserver is silent.
    // Bound each animation, including infinite ones. End/cancel always remeasure.
    for (const animation of el.getAnimations()) {
      if (animation.playState === 'running' && !highlighted.motions.has(animation))
        highlighted.motions.set(animation, performance.now() + 2000);
    }
  }
  function onMotion(event) {
    if (!highlighted?.watched.has(event.target)) return;
    if (event.type.endsWith('start')) trackMotion(event.target);
    scheduleRedraw();
  }
  function scheduleRedraw() {
    if (!highlighted || redrawFrame !== undefined) return;
    redrawFrame = requestAnimationFrame(() => {
      redrawFrame = undefined;
      if (!highlighted) return;
      redraw();
      const { motions } = highlighted;
      for (const [animation, deadline] of motions)
        if (animation.playState !== 'running' || performance.now() >= deadline) motions.delete(animation);
      if (motions.size) scheduleRedraw();
    });
  }
  function reset() {
    clear();
    live = [];
    focus = result = null;
  }
  function clear() {
    highlighted = null;
    observer?.disconnect();
    observer = undefined;
    mutations?.disconnect();
    mutations = undefined;
    if (redrawFrame !== undefined) cancelAnimationFrame(redrawFrame);
    redrawFrame = undefined;
    window.removeEventListener('scroll', scheduleRedraw, true);
    window.removeEventListener('resize', scheduleRedraw);
    window.visualViewport?.removeEventListener('resize', scheduleRedraw);
    window.visualViewport?.removeEventListener('scroll', scheduleRedraw);
    window.removeEventListener('pagehide', reset);
    for (const type of motionEvents) window.removeEventListener(type, onMotion, true);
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
  function redraw() {
    if (!highlighted) return;
    const { leaves, padding, agent, offset } = highlighted;
    const current = withHits(() => locate(leaves, padding, true, offset));
    const view = viewport();
    const r = current && intersection(current.r, view);
    if (!r) {
      layer.remove();
      return;
    }
    draw(r, agent ? '#009372' : '#5261ef');
    badge.style.left = Math.max(view.x, Math.min(view.x + view.width - 75, r.x)) + 'px';
    badge.style.top =
      Math.max(view.y, Math.min(view.y + view.height - 26, r.y > view.y + 26 ? r.y - 25 : r.y + 4)) + 'px';
  }
  function highlight(f, id, agent, name) {
    clear();
    const whole = !id || id === 'selection';
    const leaves = whole ? live : [live[f.items.findIndex((i) => i.id === id)]];
    if (!leaves[0]) return false;
    const padding = whole ? f.tracking?.margins : null;
    const offset = whole ? f.offset : null;
    const found = locate(leaves, padding, false, offset);
    if (found && !intersection(found.r, viewport()))
      found.el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    const watched = new Set([document.documentElement]);
    highlighted = { leaves, padding, agent, offset, watched, motions: new Map() };
    for (const type of motionEvents) window.addEventListener(type, onMotion, true);
    window.addEventListener('scroll', scheduleRedraw, true);
    window.addEventListener('resize', scheduleRedraw);
    window.visualViewport?.addEventListener('resize', scheduleRedraw);
    window.visualViewport?.addEventListener('scroll', scheduleRedraw);
    window.addEventListener('pagehide', reset);
    observer = new ResizeObserver(scheduleRedraw);
    // A sibling can move an inline run or hide it without resizing its own box.
    mutations = new MutationObserver(scheduleRedraw);
    // An existing sibling or a stylesheet can start covering a run without a resize.
    mutations.observe(document, { subtree: true, attributeFilter: ['style', 'class', 'hidden'] });
    if (document.head)
      mutations.observe(document.head, { subtree: true, childList: true, characterData: true });
    for (const { el } of leaves) {
      for (let parent = el; parent && !watched.has(parent); parent = parent.parentElement) {
        watched.add(parent);
        if (parent.offsetParent) observer.observe(parent.offsetParent);
      }
    }
    for (const el of watched) {
      observer.observe(el);
      trackMotion(el);
      mutations.observe(el, { attributes: true, childList: true });
    }
    for (const { runs } of leaves)
      for (const { node } of runs ?? []) mutations.observe(node, { characterData: true });
    badge.hidden = !agent || !name;
    badge.textContent = badge.hidden ? '' : '↖ ' + name;
    redraw();
    // The room restores its sidebar after the capture has been published.
    scheduleRedraw();
    return true;
  }
  function pick(p) {
    const r = rectangle(start, p);
    if (r.width < 10 || r.height < 10) return { error: '请拖出一个更大的选区' };
    const leaves = regionTargets(r);
    const bounds = boundsOf(leaves);
    if (!bounds) return { error: captureMessage };
    return describe(leaves, r, mode, margins(r, bounds.r));
  }
  function resolve(data) {
    reset();
    const index = controls();
    const targets = data.items.map((item) => find(item.key, index));
    if (!data.tracking) {
      if (targets.some((el) => !el)) return null;
      // Legacy records have no character offsets. Retain the old crop only
      // when its original keys still match the visible contents.
      const [first] = targets;
      if (!intersection(box(first), viewport()))
        first.scrollIntoView({ block: 'center', behavior: 'instant' });
      const r = intersection(offsetRect(first, data.offset), viewport());
      if (!r) return null;
      const candidates = regionTargets(r);
      const leaves = targets.map((el) => candidates.find((leaf) => leaf.el === el));
      if (leaves.some((leaf) => !leaf)) return null;
      const bounds = boundsOf(leaves);
      return bounds ? describe(leaves, r, data.kind, margins(r, bounds.r), data.offset) : null;
    }
    const { leaves, margins: padding } = data.tracking;
    const restored = [];
    for (const [i, el] of targets.entries()) {
      // A responsive breakpoint may drop a leaf. A stale path that now
      // resolves to different content must never acquire the old highlight.
      if (!el || !visible(el)) continue;
      const leaf = restore(el, leaves[i]);
      if (!leaf) return null;
      restored.push(leaf);
    }
    if (!restored.length) return null;
    const r = reveal(restored, padding);
    if (!r) return null;
    return describe(
      restored.filter((leaf) => boundsOf([leaf], true)),
      r,
      data.kind,
      padding,
    );
  }
  // Both new selections and recalls derive every outbound key from the current crop.
  function describe(leaves, r, kind, padding, offset) {
    live = leaves;
    const index = controls();
    const items = leaves.map(({ el, space }, i) => {
      const rect = box(el);
      const label = space ? el.tagName : name(el, r);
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
      ...(offset ? { offset } : { tracking: { margins: padding, leaves: leaves.map(serialize) } }),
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
        finish(withHits(() => pick(point(e))));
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
      if (data === 'area') suspended = focus && { focus, live };
      reset();
      if (data === 'operate' && suspended) {
        ({ focus, live } = suspended);
        suspended = null;
      }
      setMode(data);
      return true;
    }
    if (op === 'poll') {
      const value = result;
      result = null;
      return value ?? null;
    }
    if (op === 'clear') {
      suspended = null;
      reset();
      setMode('operate');
      return true;
    }
    if (op === 'resolve') {
      suspended = null;
      focus = withHits(() => resolve(data));
      if (focus) revision++;
      return focus;
    }
    if (op === 'valid') return !!focus;
    if (op === 'highlight') {
      suspended = null;
      // Hidden leaves keep their observers. Only rediscover a detached DOM or
      // a fresh document, using the same checked keys and stamps as recall.
      if (data.target && (!focus || live.every(({ el, runs }) =>
        !el.isConnected || runs?.every(({ node }) => node.parentElement !== el)))) {
        focus = withHits(() => resolve(data.target));
        if (focus) revision++;
      }
      return !!focus && highlight(focus, data.id, data.agent, data.name);
    }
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
