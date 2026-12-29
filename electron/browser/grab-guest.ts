// Adapted from Orca 9632b2a32d1, src/main/browser/element-grab/grab-guest-{foundation,content,element-context,overlay,react}-script.ts
// Copyright (c) 2026 Lovecast Inc. MIT. See THIRD_PARTY_NOTICES.md.

import { pickerPalette } from './picker-palette.js';

// Only the main process chooses these fixed scripts and supplies numeric positions.
const common = `
  const BUDGET = {selectorMaxLength:360, reactComponentsMaxLength:180, sourceFileMaxLength:240};
  var SECRET_PATTERNS = [
    'access_token', 'auth_token', 'api_key', 'apikey', 'client_secret',
    'oauth_state', 'x-amz-', 'session_id', 'sessionid', 'csrf',
    'secret', 'password', 'passwd'
  ];

var STYLE_PROPS = [
    'display', 'position', 'width', 'height', 'margin', 'padding',
    'color', 'backgroundColor', 'border', 'borderRadius', 'fontFamily',
    'fontSize', 'fontWeight', 'lineHeight', 'textAlign', 'zIndex'
  ];

  // Mirrors sliceAtCodeUnitLimit: guest scripts cannot import shared code.
  function sliceCodeUnits(s, limit) {
    if (limit <= 0) return '';
    if (s.length <= limit) return s;
    var code = s.charCodeAt(limit - 1);
    var end = code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit;
    return s.slice(0, end);
  }

  function clampStr(s, max) {
    if (!s || typeof s !== 'string') return '';
    if (s.length <= max) return s;
    return sliceCodeUnits(s, max) + ' (truncated)';
  }

  function containsSecret(value) {
    if (!value) return false;
    var lower = value.toLowerCase();
    for (var i = 0; i < SECRET_PATTERNS.length; i++) {
      if (lower.indexOf(SECRET_PATTERNS[i]) !== -1) return true;
    }
    return false;
  }


`;

export const installPicker = `(token => {
  'use strict';
  globalThis.__ahaPicker?.close();
  ${common}
  const TEXT_NODE_SCAN_LIMIT=80;
  const privateNodes='script,style,noscript,template,textarea,input,select,option,[contenteditable],[hidden],[aria-hidden="true"],[autocomplete]';
  function createTextAccumulator() {
    return { text: '', pendingSpace: false };
  }

  function isWhitespaceCode(code) {
    return code === 32 || (code >= 9 && code <= 13) || code === 160 ||
      code === 5760 || (code >= 8192 && code <= 8202) || code === 8232 ||
      code === 8233 || code === 8239 || code === 8287 || code === 12288 ||
      code === 65279;
  }

  function appendTextSeparator(acc) {
    if (acc.text.length > 0) acc.pendingSpace = true;
  }

  function appendNormalizedText(acc, text, max) {
    var limit = max + 20;
    var value = String(text || '');
    for (var i = 0; i < value.length && acc.text.length < limit; i++) {
      var code = value.charCodeAt(i);
      if (isWhitespaceCode(code)) {
        if (acc.text.length > 0) acc.pendingSpace = true;
        continue;
      }
      if (acc.pendingSpace) {
        acc.text += ' ';
        acc.pendingSpace = false;
        if (acc.text.length >= limit) break;
      }
      acc.text += value.charAt(i);
    }
  }

  function finishAccumulatedText(acc, max) {
    return clampStr(acc.text, max);
  }

  function getBoundedText(el, max) {
    try {
      if (el.closest(privateNodes)) return '';
      var doc = document;
      var walker = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      var acc = createTextAccumulator();
      var inspected = 0;
      var node = walker.nextNode();
      while (node && acc.text.length < max + 20 && inspected < TEXT_NODE_SCAN_LIMIT) {
        inspected++;
        const parent=node.parentElement;
        if (!parent || parent.closest(privateNodes) || !parent.checkVisibility({visibilityProperty:true,opacityProperty:true})) {
          node=walker.nextNode(); continue;
        }
        appendTextSeparator(acc);
        var remaining = max + 20 - acc.text.length - (acc.pendingSpace ? 1 : 0);
        if (remaining <= 0) break;
        appendNormalizedText(acc, sliceCodeUnits(node.nodeValue || '', remaining), max);
        node = walker.nextNode();
      }
      return finishAccumulatedText(acc, max);
    } catch (e) {
      return '';
    }
  }

  function getAriaLabelledByIds(value) {
    var ids = [];
    var tokenStart = -1;
    for (var index = 0; index <= value.length; index++) {
      var isEnd = index === value.length;
      if (!isEnd && !isAriaLabelledBySeparator(value.charCodeAt(index))) {
        if (tokenStart === -1) tokenStart = index;
        continue;
      }
      if (tokenStart !== -1) {
        ids.push(value.slice(tokenStart, index));
        tokenStart = -1;
        if (ids.length >= 32) break;
      }
    }
    return ids;
  }

  function isAriaLabelledBySeparator(code) {
    return code === 32 ||
      (code >= 9 && code <= 13) ||
      code === 160 ||
      code === 5760 ||
      (code >= 8192 && code <= 8202) ||
      code === 8232 ||
      code === 8233 ||
      code === 8239 ||
      code === 8287 ||
      code === 12288 ||
      code === 65279;
  }

  function getAccessibility(el) {
    var role = el.getAttribute('role') || el.tagName.toLowerCase();
    var ariaLabel = el.getAttribute('aria-label') || null;
    var ariaLabelledBy = el.getAttribute('aria-labelledby') || null;
    var accessibleName = null;
    if (ariaLabel) {
      accessibleName = ariaLabel;
    } else if (ariaLabelledBy) {
      var parts = getAriaLabelledByIds(ariaLabelledBy.slice(0,1024));
      var names = [];
      var doc = document;
      for (var i = 0; i < parts.length; i++) {
        var ref = doc.getElementById(parts[i]);
        if (ref) names.push(getBoundedText(ref, 100));
      }
      if (names.length) accessibleName = names.join(' ');
    } else {
      var tag = el.tagName.toLowerCase();
      if (tag === 'button' || tag === 'a' || tag === 'label' || /^h[1-6]$/.test(tag)) {
        accessibleName = getBoundedText(el, 100);
      } else if (el.getAttribute('title')) {
        accessibleName = el.getAttribute('title');
      } else if (el.getAttribute('alt')) {
        accessibleName = el.getAttribute('alt');
      }
    }
    return {
      role: role,
      accessibleName: accessibleName,
      ariaLabel: ariaLabel,
      ariaLabelledBy: ariaLabelledBy
    };
  }
  function getComputedStyleSubset(el) {
    var doc = document;
    var cs = (doc.defaultView || window).getComputedStyle(el);
    var result = {};
    for (var i = 0; i < STYLE_PROPS.length; i++) {
      result[STYLE_PROPS[i]] = cs.getPropertyValue(
        STYLE_PROPS[i].replace(/[A-Z]/g, function(m) { return '-' + m.toLowerCase(); })
      ) || '';
    }
    return result;
  }

  function cssEscape(value) {
    if (window.CSS && typeof window.CSS.escape === 'function') {
      return window.CSS.escape(value);
    }
    return String(value).replace(/[^a-zA-Z0-9_-]/g, function(ch) {
      return '\\\\' + ch;
    });
  }

  function looksHashy(value) {
    return /^[A-Za-z0-9_-]{12,}$/.test(value) && /\\d/.test(value) && /[A-Z]/.test(value);
  }

  function getStableClasses(el, maxCount) {
    if (!el.classList) return [];
    var result = [];
    for (var i = 0; i < Math.min(20, el.classList.length) && result.length < maxCount; i++) {
      var cls = el.classList[i];
      if (!cls || cls.length > 60 || containsSecret(cls)) continue;
      if (/^css-[a-z0-9]+$/i.test(cls) || looksHashy(cls)) continue;
      result.push(cls);
    }
    return result;
  }

  function buildSelectorPart(el) {
    var tag = el.tagName.toLowerCase();
    var id = el.id;
    if (id && id.length < 64 && !looksHashy(id) && !containsSecret(id)) {
      return tag + '#' + cssEscape(id);
    }
    var classes = getStableClasses(el, 2);
    if (classes.length > 0) {
      return tag + classes.map(function(cls) { return '.' + cssEscape(cls); }).join('');
    }
    return tag;
  }

  function isUniqueSelector(doc, selector) {
    try {
      return doc.querySelectorAll(selector).length === 1;
    } catch(e) {
      return false;
    }
  }

  function getNthOfTypeSuffix(current) {
    var tag = current.tagName;
    var index = 1;
    var sibling = current.previousElementSibling;
    while (sibling) {
      if (sibling.tagName === tag) index++;
      sibling = sibling.previousElementSibling;
    }
    if (index > 1) return ':nth-of-type(' + index + ')';

    sibling = current.nextElementSibling;
    while (sibling) {
      if (sibling.tagName === tag) return ':nth-of-type(1)';
      sibling = sibling.nextElementSibling;
    }
    return '';
  }

  function buildSelector(el) {
    var parts = [];
    var current = el;
    var doc = document;
    while (current && current.nodeType === Node.ELEMENT_NODE && current !== doc.body && parts.length < 10) {
      var part = buildSelectorPart(current);
      var parent = current.parentElement;
      if (parent && !isUniqueSelector(doc, [part].concat(parts).join(' > '))) {
        part += getNthOfTypeSuffix(current);
      }
      parts.unshift(part);
      var selector = parts.join(' > ');
      if (isUniqueSelector(doc, selector)) {
        return clampStr(selector, BUDGET.selectorMaxLength);
      }
      current = parent;
    }
    return clampStr(parts.join(' > ') || el.tagName.toLowerCase(), BUDGET.selectorMaxLength);
  }


  const host=document.createElement('div');
  host.style.cssText='all:initial!important;position:fixed!important;inset:0!important;pointer-events:none!important;z-index:2147483647!important';
  const shadow=host.attachShadow({mode:'closed'});
  const overlay=document.createElement('div');
  overlay.popover='manual';
  overlay.style.cssText='position:fixed;inset:0;margin:0;padding:0;border:0;background:transparent;pointer-events:none;width:100vw;height:100vh;max-width:none;max-height:none;';
  shadow.append(overlay);
  const box=document.createElement('div'), label=document.createElement('div');
  box.style.cssText='position:fixed;box-sizing:border-box;outline:2px solid #318bfa;border-radius:4px;background:#318bfa20;box-shadow:0 0 0 3px #fff9;pointer-events:none';
  label.style.cssText='position:fixed;padding:4px 8px;border-radius:5px;background:#1358b4;color:white;font:12px/17px system-ui;white-space:nowrap;max-width:90vw;overflow:hidden;text-overflow:ellipsis;pointer-events:none';
  overlay.append(box,label);
  // The isolated world's WeakMap does not retain elements and dies with this document.
  const identity=globalThis.__ahaIdentity??={keys:new WeakMap(),serial:0};
  identity.refs??=new Map();
  const palette=(${pickerPalette.toString()})(overlay,identity);
  let last=null, pointed=null, selected=null;
  const rectOf=el=>{
    const b=el.getBoundingClientRect();
    return {x:b.x,y:b.y,width:b.width,height:b.height};
  };
  const blocked=el=>!el || el===host || el===document.body || el===document.documentElement ||
      !!el.closest(privateNodes+',video,audio,canvas,object,embed,iframe,frame,fencedframe') ||
      el.localName.includes('-') || el.shadowRoot;
  function hide(){
    box.style.visibility=label.style.visibility='hidden';
  }
  function close(){
    window.removeEventListener('scroll',reset,true);
    palette.dispose();host.remove();
    delete globalThis.__ahaPicker;
  }
  function reset(){selected=pointed=null;hide()}
  function highlight(x,y){
    if(last)return;
    if(palette.hit(x,y))return reset();
    const el=document.elementFromPoint(x,y);
    if(pointed!==el){pointed=selected=el}
    paint(selected);
  }
  function step(dir){
    if(!selected?.isConnected||!pointed?.isConnected)return;
    let next=selected.parentElement;
    if(dir<0){
      next=pointed;
      while(next && next.parentElement!==selected)next=next.parentElement;
    }
    if(!blocked(next)){selected=next;paint(next)}
  }
  function paint(el){
    if(!el || el===document.body || el===document.documentElement) return hide();
    const b=rectOf(el);
    Object.assign(box.style,{left:b.x+'px',top:b.y+'px',width:b.width+'px',height:b.height+'px'});
    label.textContent=blocked(el)?'请改用区域截图':el.localName+'   '+Math.round(b.width)+' × '+Math.round(b.height)+(el!==pointed?'   ↑ ↓':'');
    box.style.visibility=label.style.visibility='visible';
    label.style.left=Math.max(4,Math.min(b.x,innerWidth-label.offsetWidth-6))+'px';
    label.style.top=Math.max(2,b.y>34?b.y-31:Math.min(innerHeight-30,b.y+b.height+5))+'px';
  }
  function take(x,y,keyboard){
    hide();
    if(!keyboard){
      const action=palette.hit(x,y,true);
      if(action)return action;
    }
    palette.hide(true);
    const hit=document.elementFromPoint(x,y);
    if(keyboard&&(!pointed||pointed!==hit))return null;
    const el=hit===pointed&&selected?.contains(hit)?selected:hit;
    if(blocked(el) || el.querySelector('input,select,textarea,[contenteditable],iframe,video,canvas')) return null;
    if(!identity.keys.has(el)) identity.keys.set(el,++identity.serial);
    identity.refs.set(identity.keys.get(el),new WeakRef(el));
    if(identity.refs.size>512)identity.refs.delete(identity.refs.keys().next().value);
    const rect=rectOf(el);
    const a=getAccessibility(el);
    const text=getBoundedText(el,200);
    last={el,rect,x,y,text,hit};
    return {key:identity.keys.get(el),tag:el.localName,selector:buildSelector(el),text,
      name:clampStr(a.accessibleName,120),role:clampStr(a.role,60),styles:getComputedStyleSubset(el),rect,
      viewport:{width:innerWidth,height:innerHeight}};
  }
  function check(){
    const entry=last;
    if(!entry || !entry.el.isConnected || entry.hit!==document.elementFromPoint(entry.x,entry.y) || !entry.el.contains(entry.hit) ||
      blocked(entry.el) || getBoundedText(entry.el,200)!==entry.text) return false;
    const now=rectOf(entry.el);
    return Object.keys(now).every(k=>now[k]===entry.rect[k]);
  }
  function release(){
    last=null;
    hide();palette.hide(false);
  }
  hide();
  document.documentElement.append(host);
  try { overlay.showPopover(); } catch { overlay.removeAttribute('popover'); }
  window.addEventListener('scroll',reset,true);
  globalThis.__ahaPicker={token,highlight,step,take,check,release,close,sync:palette.sync,end:palette.end,fade:palette.fade,rects:palette.rects};
  return true;
})`;

// React expandos exist only in the page world. No bridge, request token or host data enters it.
export const localReactProbe = `((x,y) => {
  ${common}
  function getFiberFromElement(el) {
    var keys = Object.keys(el).slice(0, 150);
    for (var i = 0; i < keys.length; i++) {
      if (keys[i].indexOf('__reactFiber$') === 0 || keys[i].indexOf('__reactInternalInstance$') === 0) {
        try {
          return Object.getOwnPropertyDescriptor(el, keys[i])?.value || null;
        } catch (e) {
          return null;
        }
      }
    }
    return null;
  }

  function getComponentNameFromFiber(fiber) {
    if (!fiber) return null;
    var type = fiber.type || fiber.elementType;
    if (!type || typeof type === 'string') return null;
    if (type.displayName || type.name) return type.displayName || type.name;
    if (type.render && (type.render.displayName || type.render.name)) {
      return type.render.displayName || type.render.name;
    }
    if (type.type && (type.type.displayName || type.type.name)) {
      return type.type.displayName || type.type.name;
    }
    return null;
  }

  function shouldSkipReactName(name) {
    if (!name || name.length <= 2) return true;
    return /^(Fragment|Root|Routes|Route|Outlet|Provider|Consumer|Profiler|Suspense)$/.test(name) ||
      /(?:Boundary|BoundaryHandler|Router|Provider|Consumer|Context|Wrapper)$/.test(name) ||
      /^(Inner|Outer|Client|Server|RSC|Dev|React|Hot)/.test(name);
  }

  function cleanSourcePath(path) {
    if (!path) return '';
    return String(path)
      .replace(/[?#].*$/, '')
      .replace(/^turbopack:\\/\\/\\/\\[project\\]\\//, '')
      .replace(/^webpack-internal:\\/\\/\\/\\.\\//, '')
      .replace(/^webpack-internal:\\/\\/\\//, '')
      .replace(/^webpack:\\/\\/\\/\\.\\//, '')
      .replace(/^webpack:\\/\\/\\//, '')
      .replace(/^turbopack:\\/\\/\\//, '')
      .replace(/^https?:\\/\\/[^/]+\\//, '')
      .replace(/^file:\\/\\/\\//, '/')
      .replace(/^\\([^)]+\\)\\/\\.\\//, '')
      .replace(/^\\.\\//, '');
  }

  function getReactMetadata(el) {
    try {
      var fiber = getFiberFromElement(el);
      var components = [];
      var sourceFile = null;
      var depth = 0;
      while (fiber && depth < 35) {
        var name = getComponentNameFromFiber(fiber);
        if (name && !shouldSkipReactName(name) && components.indexOf(name) === -1 && components.length < 6) {
          components.push(name);
        }
        var source = fiber._debugSource || (fiber._debugOwner && fiber._debugOwner._debugSource);
        if (!sourceFile && source && source.fileName && source.lineNumber) {
          sourceFile = cleanSourcePath(source.fileName) + ':' + source.lineNumber +
            (source.columnNumber !== undefined ? ':' + source.columnNumber : '');
          if (containsSecret(sourceFile)) {
            sourceFile = null;
          }
        }
        fiber = fiber.return;
        depth++;
      }
      return {
        reactComponents: components.length > 0
          ? clampStr(components.slice().reverse().map(function(c) { return '<' + c + '>'; }).join(' '), BUDGET.reactComponentsMaxLength)
          : null,
        sourceFile: sourceFile ? clampStr(sourceFile, BUDGET.sourceFileMaxLength) : null
      };
    } catch (e) {
      return { reactComponents: null, sourceFile: null };
    }
  }


  const el=document.elementFromPoint(x,y);
  return el && getReactMetadata(el);
})`;
