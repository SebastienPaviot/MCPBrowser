// MCP Browser Bridge — page helpers.
// Author: Sébastien Paviot (https://github.com/SebastienPaviot)
// Copyright (c) 2026 Sébastien Paviot
//
// Code injected into the page's main world through CDP Runtime.evaluate.
// It is stringified, so it must be fully self-contained (no outer references).
// It installs window.__mcp, a small toolkit used by the extension's background script.

export function installMcpHelpers() {
  const VERSION = 7;
  if (window.__mcp && window.__mcp.version === VERSION) return;

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK', 'BASE']);
  const INTERACTIVE_ROLES = new Set([
    'button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
    'option', 'switch', 'textbox', 'combobox', 'searchbox', 'slider', 'spinbutton', 'treeitem',
  ]);
  const INTERACTIVE_SELECTOR =
    'a[href],button,input:not([type=hidden]),select,textarea,summary,[contenteditable=""],[contenteditable=true],' +
    [...INTERACTIVE_ROLES].map((r) => `[role=${r}]`).join(',');

  const refMap = new Map(); // ref -> WeakRef(element)
  const elRefs = new WeakMap(); // element -> ref
  let nextRef = 1;

  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const clip = (s, n = 80) => {
    s = norm(s);
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
  };
  const q = (s) => JSON.stringify(s);
  const styleOf = (el) => el.ownerDocument.defaultView.getComputedStyle(el);

  function refOf(el) {
    let r = elRefs.get(el);
    if (!r) {
      r = String(nextRef++);
      elRefs.set(el, r);
    }
    refMap.set(r, new WeakRef(el));
    return r;
  }

  function byRef(ref) {
    const key = String(ref).trim().replace(/^\[|\]$/g, '').replace(/^e(?=\d)/, '');
    if (!/^\d+$/.test(key)) {
      throw new Error(
        `"${clip(ref)}" is not an element ref. A ref is the number shown in brackets by snapshot or find_elements, e.g. "12". ` +
          'Call find_elements with this text to get one, or pass a CSS selector as "selector".',
      );
    }
    const w = refMap.get(key);
    const el = w && w.deref();
    if (!el || !el.isConnected) {
      throw new Error(`Element ref ${ref} not found or detached (page changed?). Take a new snapshot.`);
    }
    return el;
  }

  // querySelector that also looks into open shadow roots and same-origin iframes.
  function qsaDeep(selector, root = document, out = [], limit = 1000) {
    let found;
    try {
      found = root.querySelectorAll(selector);
    } catch (e) {
      throw new Error(`Invalid CSS selector: ${selector}`);
    }
    for (const el of found) {
      out.push(el);
      if (out.length >= limit) return out;
    }
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) qsaDeep(selector, el.shadowRoot, out, limit);
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
        let d = null;
        try {
          d = el.contentDocument;
        } catch (e) {}
        if (d) qsaDeep(selector, d, out, limit);
      }
      if (out.length >= limit) return out;
    }
    return out;
  }

  function resolve(t = {}) {
    if (t.ref != null && t.ref !== '') return byRef(t.ref);
    if (t.selector) {
      const el = qsaDeep(t.selector, document, [], 1)[0];
      if (!el) throw new Error(`No element matches selector: ${t.selector}`);
      return el;
    }
    throw new Error('Provide an element "ref" (from snapshot/find_elements) or a CSS "selector".');
  }

  function frameOffset(el) {
    let ox = 0;
    let oy = 0;
    let win = el.ownerDocument.defaultView;
    while (win && win !== window) {
      const fe = win.frameElement;
      if (!fe) break;
      const r = fe.getBoundingClientRect();
      ox += r.left + fe.clientLeft;
      oy += r.top + fe.clientTop;
      win = fe.ownerDocument.defaultView;
    }
    return [ox, oy];
  }

  function absRect(el) {
    const r = el.getBoundingClientRect();
    const [ox, oy] = frameOffset(el);
    return { x: r.left + ox, y: r.top + oy, width: r.width, height: r.height };
  }

  function isVisible(el, st) {
    st = st || styleOf(el);
    if (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse') return false;
    if (parseFloat(st.opacity) === 0) return false;
    if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function deepActiveElement() {
    let a = document.activeElement;
    for (let i = 0; a && i < 20; i++) {
      if (a.shadowRoot && a.shadowRoot.activeElement) {
        a = a.shadowRoot.activeElement;
        continue;
      }
      if (a.tagName === 'IFRAME' || a.tagName === 'FRAME') {
        let d = null;
        try {
          d = a.contentDocument;
        } catch (e) {}
        if (d && d.activeElement && d.activeElement !== d.body) {
          a = d.activeElement;
          continue;
        }
      }
      break;
    }
    return a;
  }

  function deepElementFromPoint(x, y) {
    let doc = document;
    let ox = 0;
    let oy = 0;
    let hit = doc.elementFromPoint(x, y);
    for (let i = 0; hit && i < 20; i++) {
      if (hit.shadowRoot) {
        const inner = hit.shadowRoot.elementFromPoint(x - ox, y - oy);
        if (inner && inner !== hit) {
          hit = inner;
          continue;
        }
      }
      if (hit.tagName === 'IFRAME' || hit.tagName === 'FRAME') {
        let d = null;
        try {
          d = hit.contentDocument;
        } catch (e) {}
        if (d) {
          const r = hit.getBoundingClientRect();
          ox += r.left + hit.clientLeft;
          oy += r.top + hit.clientTop;
          doc = d;
          const inner = d.elementFromPoint(x - ox, y - oy);
          if (inner) {
            hit = inner;
            continue;
          }
        }
      }
      break;
    }
    return hit;
  }

  // Parent as rendered: through slots, shadow roots and same-origin frames.
  function parentDeep(n) {
    return n.assignedSlot || n.parentNode || n.host || (n.defaultView && n.defaultView.frameElement);
  }

  function containsDeep(a, b) {
    for (let n = b; n; n = parentDeep(n)) {
      if (n === a) return true;
    }
    return false;
  }

  // "hit" is on top of "el". Is it only a part of the same control (styled checkbox, label, placeholder drawn over a
  // field), so that clicking it is clicking the control?
  function sameControl(el, hit) {
    let common = null;
    let control = null;
    for (let n = hit; n; n = parentDeep(n)) {
      if (n.nodeType !== 1) continue;
      if (n.tagName === 'LABEL' && n.control === el) return true;
      if (!control && n.matches(INTERACTIVE_SELECTOR)) control = n;
      if (containsDeep(n, el)) {
        common = n;
        break;
      }
    }
    if (control) return control === common;
    if (!common || common.tagName === 'BODY' || common.tagName === 'HTML') return false;
    // A small wrapper that holds nothing else to click, with the layer inside it (not a page-wide backdrop).
    const c = absRect(common);
    const h = absRect(hit);
    if (c.height > Math.max(120, absRect(el).height * 1.5)) return false;
    if (h.x < c.x - 4 || h.y < c.y - 4 || h.x + h.width > c.x + c.width + 4 || h.y + h.height > c.y + c.height + 4) return false;
    return ![...common.querySelectorAll(INTERACTIVE_SELECTOR)].some((n) => n !== el && !containsDeep(n, el) && !containsDeep(el, n) && isVisible(n));
  }

  // Name a covering element, and the layer it belongs to (banner, dialog).
  function describeCover(hit) {
    for (let n = hit; n; n = parentDeep(n)) {
      if (n.nodeType !== 1 || n.tagName === 'BODY' || n.tagName === 'HTML') continue;
      if (n.matches('dialog,[role=dialog],[role=alertdialog],[aria-modal=true]') || /^(fixed|sticky)$/.test(styleOf(n).position)) {
        return n === hit ? shortDesc(hit) : `${shortDesc(hit)} in ${shortDesc(n)}`;
      }
    }
    return shortDesc(hit);
  }

  function roleOf(el) {
    const r = el.getAttribute('role');
    if (r) return r.split(/\s+/)[0];
    const t = el.tagName;
    switch (t) {
      case 'A':
        return el.hasAttribute('href') ? 'link' : 'generic';
      case 'BUTTON':
        return 'button';
      case 'SELECT':
        return el.multiple ? 'listbox' : 'combobox';
      case 'TEXTAREA':
        return 'textbox';
      case 'SUMMARY':
        return 'summary';
      case 'IMG':
        return 'img';
      case 'VIDEO':
        return 'video';
      case 'AUDIO':
        return 'audio';
      case 'OPTION':
        return 'option';
      case 'INPUT': {
        const ty = (el.type || 'text').toLowerCase();
        const m = {
          checkbox: 'checkbox', radio: 'radio', range: 'slider', number: 'spinbutton', button: 'button',
          submit: 'button', reset: 'button', image: 'button', file: 'file-input', search: 'searchbox',
          color: 'color-picker', date: 'date', 'datetime-local': 'datetime', time: 'time', month: 'month', week: 'week',
        };
        return m[ty] || 'textbox';
      }
    }
    if (/^H[1-6]$/.test(t)) return 'heading';
    if (el.isContentEditable) return 'textbox';
    return t.toLowerCase();
  }

  function nameOf(el) {
    const doc = el.ownerDocument;
    const al = el.getAttribute('aria-label');
    if (al && al.trim()) return al;
    const lb = el.getAttribute('aria-labelledby');
    if (lb) {
      const t = lb.split(/\s+/).map((id) => (doc.getElementById(id) || {}).innerText || '').join(' ');
      if (norm(t)) return t;
    }
    const t = el.tagName;
    if (el.labels && el.labels.length) {
      const lt = [...el.labels].map((l) => l.innerText).join(' ');
      if (norm(lt)) return lt;
    }
    if (t === 'INPUT') {
      const ty = (el.type || '').toLowerCase();
      if (['button', 'submit', 'reset'].includes(ty)) return el.value || ty;
      if (ty === 'image') return el.alt || 'image';
      return el.getAttribute('placeholder') || el.getAttribute('title') || el.name || '';
    }
    if (t === 'SELECT' || t === 'TEXTAREA') return el.getAttribute('placeholder') || el.getAttribute('title') || el.name || '';
    if (t === 'IMG') return el.alt || el.getAttribute('title') || '';
    const txt = norm(el.innerText || el.textContent);
    if (txt) return txt;
    const img = el.querySelector && el.querySelector('img[alt]');
    if (img && img.alt) return img.alt;
    const svgTitle = el.querySelector && el.querySelector('svg title');
    if (svgTitle && svgTitle.textContent) return svgTitle.textContent;
    return el.getAttribute('title') || el.getAttribute('placeholder') || el.getAttribute('data-tooltip') || '';
  }

  function shortHref(href) {
    try {
      const u = new URL(href, location.href);
      if (u.protocol === 'javascript:') return 'javascript:…';
      return u.origin === location.origin ? u.pathname + u.search + u.hash : u.href;
    } catch (e) {
      return href;
    }
  }

  function describe(el, active) {
    const t = el.tagName;
    const role = roleOf(el);
    let s = `[${refOf(el)}] ${role}`;
    const ty = t === 'INPUT' ? (el.type || 'text').toLowerCase() : '';
    if (ty && !['text', 'checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'file', 'search', 'range', 'number'].includes(ty)) {
      s += `[type=${ty}]`;
    }
    const name = clip(nameOf(el), 100);
    if (name) s += ` ${q(name)}`;
    if (t === 'A' && el.hasAttribute('href')) s += ` -> ${clip(shortHref(el.getAttribute('href')), 90)}`;
    if (t === 'INPUT' && !['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'file'].includes(ty)) {
      const v = ty === 'password' ? (el.value ? '•'.repeat(Math.min(el.value.length, 8)) : '') : el.value;
      if (v) s += ` value=${q(clip(v, 80))}`;
      const ph = el.getAttribute('placeholder');
      if (ph && norm(ph) !== name) s += ` placeholder=${q(clip(ph, 60))}`;
    }
    if (t === 'INPUT' && ty === 'file' && el.files && el.files.length) {
      s += ` files=${q([...el.files].map((f) => f.name).join(', '))}`;
    }
    if (t === 'TEXTAREA' || (el.isContentEditable && t !== 'INPUT')) {
      const v = t === 'TEXTAREA' ? el.value : el.innerText;
      if (v && norm(v) !== name) s += ` value=${q(clip(v, 80))}`;
    }
    if (t === 'SELECT') {
      const sel = [...el.selectedOptions].map((o) => norm(o.label || o.text));
      if (sel.length) s += ` value=${q(sel.join(', '))}`;
      const opts = [...el.options].slice(0, 12).map((o) => clip(o.label || o.text, 30));
      s += ` options=[${opts.join(' | ')}${el.options.length > 12 ? ` | …+${el.options.length - 12}` : ''}]`;
    }
    if ((ty === 'checkbox' || ty === 'radio') && el.checked) s += ' checked';
    const ac = el.getAttribute('aria-checked');
    if (ac === 'true' || ac === 'mixed') s += ac === 'true' ? ' checked' : ' mixed';
    const ap = el.getAttribute('aria-pressed');
    if (ap === 'true') s += ' pressed';
    const ae = el.getAttribute('aria-expanded');
    if (ae) s += ae === 'true' ? ' expanded' : ' collapsed';
    if (el.getAttribute('aria-selected') === 'true' || (t === 'OPTION' && el.selected)) s += ' selected';
    if (t === 'DETAILS' || (t === 'SUMMARY' && el.parentElement && el.parentElement.tagName === 'DETAILS')) {
      s += (t === 'DETAILS' ? el : el.parentElement).open ? ' open' : ' closed';
    }
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') s += ' disabled';
    if (el.readOnly) s += ' readonly';
    if (el.required || el.getAttribute('aria-required') === 'true') s += ' required';
    if (el === active) s += ' focused';
    return s;
  }

  function isInteractive(el, st) {
    const t = el.tagName;
    if (t === 'A') return el.hasAttribute('href') || st.cursor === 'pointer';
    if (t === 'INPUT') return (el.type || '').toLowerCase() !== 'hidden';
    if (t === 'BUTTON' || t === 'SELECT' || t === 'TEXTAREA' || t === 'SUMMARY') return true;
    if ((t === 'VIDEO' || t === 'AUDIO') && el.controls) return true;
    const role = el.getAttribute('role');
    if (role && INTERACTIVE_ROLES.has(role)) return true;
    if (el.isContentEditable) return !(el.parentElement && el.parentElement.isContentEditable);
    const p = el.parentElement;
    if (p && p.closest(INTERACTIVE_SELECTOR)) return false; // part of an already listed control
    if (el.hasAttribute('onclick') || el.getAttribute('draggable') === 'true') return true;
    const ti = el.getAttribute('tabindex');
    if (ti !== null && parseInt(ti, 10) >= 0 && t !== 'BODY' && t !== 'HTML') return true;
    if (st.cursor === 'pointer') return !p || styleOf(p).cursor !== 'pointer';
    return false;
  }

  // Depth-first traversal over the document, open shadow roots and same-origin iframes.
  function walkAll(cb) {
    let count = 0;
    const visitChildren = (parent, ox, oy) => {
      for (let el = parent.firstElementChild; el; el = el.nextElementSibling) visit(el, ox, oy);
    };
    const visit = (el, ox, oy) => {
      if (++count > 80000) return;
      if (SKIP_TAGS.has(el.tagName)) return;
      const st = styleOf(el);
      if (st.display === 'none' && el.tagName !== 'INPUT') return;
      cb(el, ox, oy, st);
      if (el.shadowRoot) visitChildren(el.shadowRoot, ox, oy);
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
        let d = null;
        try {
          d = el.contentDocument;
        } catch (e) {}
        if (d && d.documentElement) {
          const r = el.getBoundingClientRect();
          visit(d.documentElement, ox + r.left + el.clientLeft, oy + r.top + el.clientTop);
        }
        return;
      }
      if (el.namespaceURI === SVG_NS) return; // treat an <svg> as a leaf
      visitChildren(el, ox, oy);
    };
    visit(document.documentElement, 0, 0);
  }

  function collect({ viewportOnly = false, includeHeadings = true } = {}) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const items = [];
    walkAll((el, ox, oy, st) => {
      const heading = includeHeadings && /^H[1-6]$/.test(el.tagName);
      const inter = isInteractive(el, st);
      if (!inter && !heading) return;
      const isFile = el.tagName === 'INPUT' && (el.type || '').toLowerCase() === 'file';
      const visible = isVisible(el, st);
      if (!visible && !isFile) return;
      const r = el.getBoundingClientRect();
      const x = r.left + ox;
      const y = r.top + oy;
      const inView = visible && x + r.width > 0 && y + r.height > 0 && x < vw && y < vh;
      if (viewportOnly && !inView && !isFile) return;
      let pos = '';
      if (!visible) pos = 'hidden';
      else if (y + r.height <= 0) pos = 'above';
      else if (y >= vh) pos = 'below';
      else if (!inView) pos = 'side';
      items.push({ el, heading: heading && !inter, inView, pos, rect: { x, y, w: r.width, h: r.height } });
    });
    return items;
  }

  function header() {
    const de = document.documentElement;
    return (
      `Page: ${q(document.title)}\nURL: ${location.href}\n` +
      `Viewport: ${window.innerWidth}x${window.innerHeight} | scroll: ${Math.round(window.scrollX)},${Math.round(window.scrollY)} | ` +
      `document: ${Math.max(de.scrollWidth, document.body ? document.body.scrollWidth : 0)}x${Math.max(de.scrollHeight, document.body ? document.body.scrollHeight : 0)}`
    );
  }

  function snapshot({ viewportOnly = false, maxElements = 400, includeHeadings = true, includeBounds = false } = {}) {
    let items = collect({ viewportOnly, includeHeadings });
    let omitted = 0;
    if (items.length > maxElements) {
      const keep = new Set(items.filter((i) => i.inView).slice(0, maxElements));
      for (const i of items) {
        if (keep.size >= maxElements) break;
        keep.add(i);
      }
      omitted = items.length - keep.size;
      items = items.filter((i) => keep.has(i));
    }
    const active = deepActiveElement();
    const lines = [];
    for (const i of items) {
      if (i.heading) {
        const txt = clip(i.el.innerText, 120);
        if (txt) lines.push(`${'#'.repeat(+i.el.tagName[1])} ${txt}`);
        continue;
      }
      let line = describe(i.el, active);
      if (i.pos) line += i.pos === 'hidden' ? ' (hidden)' : ` (offscreen ${i.pos})`;
      if (includeBounds) {
        const r = i.rect;
        line += ` @${Math.round(r.x + r.w / 2)},${Math.round(r.y + r.h / 2)} [${Math.round(r.w)}x${Math.round(r.h)}]`;
      }
      lines.push(line);
    }
    let out = header() + '\n';
    const dlg = document.querySelector('dialog[open],[aria-modal=true]');
    if (dlg) out += `Modal open: ${describe(dlg, active)}\n`;
    out += `\nInteractive elements${viewportOnly ? ' (viewport only)' : ''} — use the [ref] number with click/type_text/etc.:\n`;
    out += lines.join('\n') || '(none found)';
    if (omitted) out += `\n… ${omitted} more elements omitted (raise maxElements, scroll, or use find_elements).`;
    return out;
  }

  // A viewport point where a click lands on "el" itself. The middle of each line first (a link that wraps has one box per
  // line, and nothing between them), then points spread over its visible part.
  function ownPoint(el, left, top, right, bottom) {
    const [ox, oy] = frameOffset(el);
    const lines = [...el.getClientRects()]
      .map((r) => [Math.max(r.left + ox, left), Math.max(r.top + oy, top), Math.min(r.right + ox, right), Math.min(r.bottom + oy, bottom)])
      .filter(([l, t, r, b]) => r > l && b > t)
      .sort((a, b) => (b[2] - b[0]) * (b[3] - b[1]) - (a[2] - a[0]) * (a[3] - a[1]))
      .map(([l, t, r, b]) => [(l + r) / 2, (t + b) / 2]);
    return [...lines, ...OTHER_POINTS.map(([fx, fy]) => [left + (right - left) * fx, top + (bottom - top) * fy])].find(([x, y]) => {
      const h = deepElementFromPoint(x, y);
      return h && containsDeep(el, h);
    });
  }

  // Points tried when the middle of an element is not free, as fractions of its visible part.
  const OTHER_POINTS = [[0.25, 0.5], [0.75, 0.5], [0.5, 0.25], [0.5, 0.75], [0.1, 0.5], [0.9, 0.5], [0.1, 0.15], [0.9, 0.15], [0.1, 0.85], [0.9, 0.85]];

  // clear: the point is going to be pressed, so look for one where the element itself is on top, and set "blocked" if
  // there is none.
  function locate(t = {}) {
    const p = locateOnce(t, t.scroll !== false);
    if (!t.clear || !p.blocked) return p;
    // Under a sticky header, or cut off by a scrollable box: the middle of the screen may be free.
    resolve(t).scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    return locateOnce(t, true);
  }

  function locateOnce(t, scroll) {
    const el = resolve(t);
    let r = absRect(el);
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const fully = r.x >= 0 && r.y >= 0 && r.x + r.width <= vw && r.y + r.height <= vh;
    if (scroll && !fully) {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      r = absRect(el);
    }
    // Pick a point inside both the element and the viewport.
    const left = Math.max(r.x, 0);
    const top = Math.max(r.y, 0);
    const right = Math.min(r.x + r.width, vw);
    const bottom = Math.min(r.y + r.height, vh);
    const visible = right > left && bottom > top;
    let cx = visible ? (left + right) / 2 : r.x + r.width / 2;
    let cy = visible ? (top + bottom) / 2 : r.y + r.height / 2;
    let hit = visible ? deepElementFromPoint(cx, cy) : null;
    if (hit && containsDeep(el, hit)) hit = null;
    // Not on the element: an empty part of it (its container is hit), or something on top.
    const empty = !!hit && containsDeep(hit, el);
    let blocked = false;
    if (empty || (hit && t.clear)) {
      const free = ownPoint(el, left, top, right, bottom);
      if (free) [cx, cy] = free;
      else blocked = !empty && !sameControl(el, hit);
      if (free || empty) hit = null;
    }
    const covered = hit ? describeCover(hit) : null;
    return { x: r.x, y: r.y, width: r.width, height: r.height, cx, cy, inViewport: visible, covered, blocked, desc: describe(el, deepActiveElement()) };
  }

  // What a viewport point falls on: the control around it if there is one (the button, not the icon inside it).
  function describePoint({ x, y }) {
    const hit = deepElementFromPoint(x, y);
    if (!hit || hit.tagName === 'HTML' || hit.tagName === 'BODY') return null;
    let el = hit;
    for (let n = hit; n; n = n.parentNode || n.host) {
      if (n.nodeType !== 1 || n.tagName === 'HTML' || n.tagName === 'BODY') continue;
      if (isInteractive(n, styleOf(n))) {
        el = n;
        break;
      }
    }
    return describe(el, deepActiveElement());
  }

  function shortDesc(el) {
    let s = el.tagName.toLowerCase();
    if (el.id) s += '#' + el.id;
    const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2) : [];
    if (cls.length) s += '.' + cls.join('.');
    const n = clip(nameOf(el), 40);
    if (n) s += ` ${q(n)}`;
    return s;
  }

  function scrollIntoView(t) {
    const el = resolve(t);
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    return describe(el, deepActiveElement());
  }

  function info() {
    const de = document.documentElement;
    const active = deepActiveElement();
    return {
      url: location.href,
      title: document.title,
      readyState: document.readyState,
      viewport: { w: window.innerWidth, h: window.innerHeight },
      scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY) },
      doc: { w: de.scrollWidth, h: Math.max(de.scrollHeight, document.body ? document.body.scrollHeight : 0) },
      dpr: window.devicePixelRatio,
      focused: active && active !== document.body ? describe(active, active) : null,
    };
  }

  function text(t = {}) {
    const el = t.ref != null || t.selector ? resolve(t) : document.body || document.documentElement;
    let s = el.innerText != null ? el.innerText : el.textContent;
    s = String(s || '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    const max = t.maxLength || 50000;
    return s.length > max ? s.slice(0, max) + `\n… [truncated, ${s.length - max} more chars]` : s;
  }

  function html(t = {}) {
    const el = t.ref != null || t.selector ? resolve(t) : document.documentElement;
    let out;
    if (t.clean === false) {
      out = el.outerHTML;
    } else {
      const c = el.cloneNode(true);
      c.querySelectorAll('script,style,noscript,template,link[rel=stylesheet],link[rel=preload],link[rel=modulepreload]').forEach((n) => n.remove());
      c.querySelectorAll('svg').forEach((n) => {
        n.innerHTML = '';
      });
      const walker = document.createTreeWalker(c, NodeFilter.SHOW_COMMENT);
      const comments = [];
      while (walker.nextNode()) comments.push(walker.currentNode);
      comments.forEach((n) => n.remove());
      const all = [c, ...c.querySelectorAll('*')];
      for (const n of all) {
        for (const a of [...n.attributes]) {
          if (a.name === 'style' || a.name.startsWith('on')) n.removeAttribute(a.name);
          else if (a.value.length > 200) n.setAttribute(a.name, a.value.slice(0, 200) + '…');
        }
      }
      out = c.outerHTML.replace(/\n\s*\n+/g, '\n').replace(/[ \t]{2,}/g, ' ');
    }
    const max = t.maxLength || 100000;
    return out.length > max ? out.slice(0, max) + `\n<!-- truncated, ${out.length - max} more chars -->` : out;
  }

  function find(t = {}) {
    const limit = t.limit || 20;
    const needle = t.text ? norm(t.text).toLowerCase() : null;
    const exact = !!t.exact;
    const match = (s) => {
      s = norm(s).toLowerCase();
      return exact ? s === needle : s.includes(needle);
    };
    let candidates;
    if (t.selector) candidates = qsaDeep(t.selector, document, [], 5000);
    else {
      candidates = [];
      walkAll((el) => candidates.push(el));
    }
    let results = [];
    for (const el of candidates) {
      if (t.role && roleOf(el) !== t.role) continue;
      if (needle) {
        const attrs = ['aria-label', 'placeholder', 'title', 'alt', 'value'].map((a) => el.getAttribute(a)).filter(Boolean);
        const own = attrs.some(match) || (typeof el.value === 'string' && el.value && match(el.value));
        let textHit = false;
        if (!own && norm(el.textContent).toLowerCase().includes(needle)) {
          // keep the deepest element containing the text
          const childHas = [...el.children].some((c) => norm(c.textContent).toLowerCase().includes(needle));
          textHit = !childHas && match(el.innerText || el.textContent);
        }
        if (!own && !textHit) continue;
      }
      results.push(el);
    }
    // Prefer the interactive ancestor (e.g. the <button> rather than its inner <span>).
    const seen = new Set();
    const final = [];
    for (let el of results) {
      const ia = el.closest && el.closest(INTERACTIVE_SELECTOR);
      if (ia) el = ia;
      if (seen.has(el)) continue;
      seen.add(el);
      final.push(el);
    }
    const active = deepActiveElement();
    const lines = final.slice(0, limit).map((el) => {
      const vis = isVisible(el);
      let line = describe(el, active);
      if (!['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName) && !el.getAttribute('role')) {
        line += ` <${shortDesc(el)}>`;
      }
      if (!vis) line += ' (hidden)';
      else {
        const r = absRect(el);
        if (r.y + r.height <= 0 || r.y >= window.innerHeight) line += ' (offscreen)';
      }
      return line;
    });
    if (!lines.length) return 'No matching element found.';
    return lines.join('\n') + (final.length > limit ? `\n… ${final.length - limit} more` : '');
  }

  function selectOption(t = {}) {
    const el = resolve(t);
    if (el.tagName !== 'SELECT') throw new Error('Target is not a <select>. For custom dropdowns, click it then click the option.');
    const wanted = (t.values || []).map((v) => norm(v).toLowerCase());
    const opts = [...el.options];
    const hits = opts.filter(
      (o) => wanted.includes(norm(o.value).toLowerCase()) || wanted.includes(norm(o.label || o.text).toLowerCase()),
    );
    if (!hits.length) {
      throw new Error(`No option matches ${JSON.stringify(t.values)}. Available: ${opts.map((o) => o.label || o.text).join(' | ')}`);
    }
    if (el.multiple) opts.forEach((o) => (o.selected = hits.includes(o)));
    else hits[0].selected = true;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return describe(el, deepActiveElement());
  }

  function setFiles(t = {}) {
    const el = resolve(t);
    const dt = new DataTransfer();
    for (const f of t.files || []) {
      const bin = atob(f.base64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      dt.items.add(new File([bytes], f.name, { type: f.mimeType || 'application/octet-stream' }));
    }
    if (el.tagName === 'INPUT' && el.type === 'file') {
      el.files = dt.files;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return `Set ${dt.files.length} file(s) on ${describe(el, null)}`;
    }
    // Not a file input: simulate dropping the files on it (drag & drop upload zones).
    const r = el.getBoundingClientRect();
    const opts = { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    for (const type of ['dragenter', 'dragover', 'drop']) el.dispatchEvent(new DragEvent(type, opts));
    return `Dropped ${dt.files.length} file(s) on ${describe(el, null)}`;
  }

  function check(t = {}) {
    if (t.selector) {
      const el = qsaDeep(t.selector, document, [], 1)[0];
      const state = t.state || 'visible';
      if (state === 'attached') return !!el;
      if (state === 'detached') return !el;
      const vis = !!el && isVisible(el);
      return state === 'hidden' ? !vis : vis;
    }
    if (t.text != null) {
      const has = norm(document.body ? document.body.innerText : '').toLowerCase().includes(norm(t.text).toLowerCase());
      return t.state === 'hidden' || t.state === 'detached' ? !has : has;
    }
    return document.readyState === 'complete';
  }

  let marksHost = null;
  function showMarks(opts = {}) {
    hideMarks();
    const items = collect({ viewportOnly: true, includeHeadings: false }).filter((i) => i.inView);
    const active = deepActiveElement();
    const host = document.createElement('div');
    host.setAttribute('data-mcp-marks', '');
    host.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;pointer-events:none;z-index:2147483647;';
    const root = host.attachShadow({ mode: 'open' });
    const colors = ['#e6194b', '#3cb44b', '#4363d8', '#f58231', '#911eb4', '#008080', '#9a6324', '#800000', '#000075'];
    const lines = [];
    items.slice(0, opts.maxElements || 300).forEach((it, idx) => {
      const c = colors[idx % colors.length];
      const { x, y, w, h } = it.rect;
      const ref = refOf(it.el);
      const box = document.createElement('div');
      box.style.cssText = `position:fixed;left:${x}px;top:${y}px;width:${w}px;height:${h}px;border:2px solid ${c};box-sizing:border-box;`;
      const lab = document.createElement('div');
      lab.textContent = ref;
      const ly = y >= 15 ? y - 15 : y;
      lab.style.cssText = `position:fixed;left:${Math.max(0, x)}px;top:${ly}px;background:${c};color:#fff;font:bold 11px/14px monospace;padding:0 3px;border-radius:2px;`;
      root.append(box, lab);
      lines.push(describe(it.el, active));
    });
    document.documentElement.appendChild(host);
    marksHost = host;
    return header() + '\n\nMarked elements (label = ref):\n' + (lines.join('\n') || '(none)');
  }

  function hideMarks() {
    document.querySelectorAll('[data-mcp-marks]').forEach((n) => n.remove());
    marksHost = null;
    return true;
  }

  window.__mcp = {
    version: VERSION,
    snapshot, locate, describePoint, scrollIntoView, info, text, html, find, selectOption, setFiles, check,
    showMarks, hideMarks,
    get: (t) => resolve(t),
    describeFocused: () => {
      const a = deepActiveElement();
      return a && a.tagName !== 'BODY' && a.tagName !== 'HTML' ? describe(a, a) : null;
    },
  };
}
