// CPM-o 浏览器伴读：content script —— 读结构 / 高亮讲解 / 分步导览 / 译文插入 / 代操作。
//
// - 元素一律用整数编号寻址：读到的模块、段落、可操作控件都打 data-cpmo-block="<n>"（页面生命周期内稳定、已有就复用），
//   三者共用一个编号空间；命令按 block 找元素，找不到再按 text 兜底（取包含该文字、面积最小的可见元素）。
// - 视觉：高亮框用超大 box-shadow 做暗化遮罩（遮罩 pointer-events:none，页面照常可用），旁边一个讲解气泡。
// - 事件只在用户点气泡按钮时发（tour_step / tour_end / highlight_ack）；模型驱动的翻页不回发，防回环。
// - 页面内容与模型讲解词都是不可信文本：一律 textContent，绝不拼 innerHTML。
// - 纯逻辑（截断、编号校验、导览状态机、文案表……）在 reading-core.js，由 manifest 先于本文件注入。
(() => {
  const core = globalThis.__cpmoReadingCore;
  if (!core) return;

  // 防重复注入：同一个扩展实例已装好就跳过；旧实例已失效（扩展被重新加载）则先拆掉它再装。
  const previous = window.__cpmoReadingInstalled;
  if (previous && typeof previous.alive === 'function' && previous.alive()) return;
  if (previous && typeof previous.dispose === 'function') {
    try {
      previous.dispose();
    } catch (_e) {
      /* 旧实例已不可用 */
    }
  }

  const runtime = chrome.runtime;
  const L = core.LIMITS;
  const S = core.stringsFor(navigator.language);

  const BLOCK_ATTR = 'data-cpmo-block';
  const TRANS_FOR_ATTR = 'data-cpmo-trans-for';
  const ACT_ATTR = 'data-cpmo-act';
  const CLS = {
    root: '__cpmo-root',
    box: '__cpmo-box',
    boxPop: '__cpmo-box-pop',
    bubble: '__cpmo-bubble',
    bubbleEnter: '__cpmo-bubble-enter',
    moving: '__cpmo-moving',
    dragging: '__cpmo-dragging',
    head: '__cpmo-head',
    mark: '__cpmo-mark',
    label: '__cpmo-label',
    counter: '__cpmo-counter',
    note: '__cpmo-note',
    actions: '__cpmo-actions',
    btn: '__cpmo-btn',
    trans: '__cpmo-trans',
  };
  const OURS_SELECTOR = `.${CLS.root}, .${CLS.trans}`;
  const HEADING_TAG = /^H[1-6]$/;
  const PARA_TAG = /^(P|LI|BLOCKQUOTE|PRE|FIGCAPTION|H[1-6])$/;
  const PARA_SELECTOR = 'p, li, blockquote, pre, figcaption, h1, h2, h3, h4';
  const BLOCK_SELECTOR =
    'main > *, article, section, [role="region"], [role="main"] > *, [class*="card"], [class*="panel"], [class*="module"], [class*="section"]';
  const CONTROL_SELECTOR =
    'a[href], button, input, select, textarea, [role="button"], [role="tab"], [role="menuitem"], [role="link"], [role="checkbox"], [role="switch"], [contenteditable="true"]';
  const TEXT_MATCH_SELECTOR = 'h1, h2, h3, h4, h5, h6, a, button, label, legend, th, td, li, p, span, div, input, textarea, [role]';
  const SECTION_CANDIDATE_SELECTOR = 'section, article, [role="region"]';
  const ACT_ACTIONS = ['click', 'fill', 'scroll_to'];

  function fail(code, message) {
    throw core.makeError(code, message);
  }

  /** 本实例所属的扩展上下文还在（扩展被重新加载 / 停用 / 卸载后 runtime.id 变成 undefined）。 */
  function alive() {
    try {
      return !!runtime.id;
    } catch (_e) {
      return false;
    }
  }

  // ───────────────────────── 元素编号 ─────────────────────────

  let seq = 0;
  document.querySelectorAll(`[${BLOCK_ATTR}]`).forEach((el) => {
    const n = core.parseBlockId(el.getAttribute(BLOCK_ATTR));
    if (n !== null && n > seq) seq = n;
  });

  function elementByBlock(n) {
    return document.querySelector(`[${BLOCK_ATTR}="${n}"]`);
  }

  /** 元素的编号：已有就复用；没有（或页面克隆节点带来了重复编号）就分配新的。 */
  function blockIdOf(el) {
    const n = core.parseBlockId(el.getAttribute(BLOCK_ATTR));
    if (n !== null && elementByBlock(n) === el) {
      if (n > seq) seq = n;
      return n;
    }
    seq += 1;
    el.setAttribute(BLOCK_ATTR, String(seq));
    return seq;
  }

  // ───────────────────────── 元素工具 ─────────────────────────

  function isOurs(el) {
    return !!(el && el.closest && el.closest(OURS_SELECTOR));
  }

  function visible(el) {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const style = getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none';
  }

  function textOf(el) {
    return core.normalizeSpace(el.innerText);
  }

  function mainRoot() {
    return document.querySelector('main, article, [role="main"]') || document.body;
  }

  function headingOf(el) {
    if (HEADING_TAG.test(el.tagName)) return textOf(el);
    const h = el.querySelector('h1, h2, h3, h4');
    return h ? textOf(h) : '';
  }

  /** 缺讲解词时的兜底：目标的标题，否则正文开头。 */
  function noteFor(el) {
    return core.defaultNote(headingOf(el), el.innerText);
  }

  function labelTextOf(el) {
    const label = el.labels && el.labels[0];
    return label ? textOf(label) : '';
  }

  /** 控件的可读名字。输入类控件不读用户填的值（可能是密码 / 私人内容），只读标签 / 占位符等。 */
  function controlLabel(el) {
    const tag = el.tagName;
    const aria = el.getAttribute('aria-label') || '';
    const title = el.getAttribute('title') || '';
    if (tag === 'INPUT') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'submit' || type === 'button' || type === 'reset') return core.normalizeSpace(el.value || aria || title);
      return core.normalizeSpace(aria || labelTextOf(el) || el.getAttribute('placeholder') || title || el.getAttribute('name') || '');
    }
    if (tag === 'TEXTAREA' || tag === 'SELECT') {
      return core.normalizeSpace(aria || labelTextOf(el) || el.getAttribute('placeholder') || title || el.getAttribute('name') || '');
    }
    if (el.isContentEditable) {
      return core.normalizeSpace(aria || title || el.getAttribute('data-placeholder') || el.getAttribute('placeholder') || '');
    }
    return core.normalizeSpace(el.innerText || aria || title);
  }

  /** 文字兜底：包含该文字（≤400 字）、面积最小的可见元素；跳过我们自己的气泡与译文。 */
  function findByText(text) {
    const needle = core.normalizeSpace(text).toLowerCase();
    if (!needle) return null;
    const compactNeedle = needle.replace(/\s+/g, '');
    let best = null;
    let bestArea = Infinity;
    for (const el of document.querySelectorAll(TEXT_MATCH_SELECTOR)) {
      if (isOurs(el)) continue;
      const isField = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA';
      // 便宜的预筛：textContent 不含这段字，innerText 也不会含
      if (!isField && !(el.textContent || '').toLowerCase().replace(/\s+/g, '').includes(compactNeedle)) continue;
      if (!visible(el)) continue;
      const t = (isField ? controlLabel(el) : textOf(el)).toLowerCase();
      if (!t || Array.from(t).length > L.textMatch || !t.includes(needle)) continue;
      const r = el.getBoundingClientRect();
      const area = r.width * r.height;
      if (area < bestArea) {
        best = el;
        bestArea = area;
      }
    }
    return best;
  }

  function resolveTarget(block, text) {
    if (block !== undefined) {
      const el = elementByBlock(block);
      if (el && el.isConnected && !isOurs(el)) return el;
    }
    if (text) return findByText(text);
    return null;
  }

  /** 读 {block?, text?}：编号给了但不合法 → bad_args；两者都没有 → bad_args。 */
  function readTarget(args) {
    const b = core.optionalBlock(args.block);
    if (!b.ok) fail('bad_args', 'arg=block');
    const text = typeof args.text === 'string' ? core.clip(args.text, L.textMatch) : '';
    if (b.value === undefined && !text) fail('bad_args', 'arg=block');
    return { block: b.value, text };
  }

  function requireTarget(t) {
    const el = resolveTarget(t.block, t.text);
    if (!el) fail('block_not_found', t.block !== undefined ? `block=${t.block}` : 'by=text');
    return el;
  }

  /**
   * 标题 → 所在模块：直接框标题观感差，向上找一个「明显比标题大、又不至于是整页」的容器；
   * 容器过大（整节 / 接近整页）就退回标题本身——长文伴读应该用 section_read 拿段落编号逐段高亮。
   */
  function expandModule(el) {
    if (!HEADING_TAG.test(el.tagName)) return el;
    const hr = el.getBoundingClientRect();
    let cur = el.parentElement;
    for (let i = 0; i < 4 && cur && cur !== document.body && cur !== document.documentElement; i++) {
      const r = cur.getBoundingClientRect();
      if (r.height >= Math.max(hr.height * 2.5, 140)) {
        return r.height <= Math.max(innerHeight * 0.85, 620) ? cur : el;
      }
      cur = cur.parentElement;
    }
    return el;
  }

  function reducedMotion() {
    try {
      return matchMedia('(prefers-reduced-motion: reduce)').matches;
    } catch (_e) {
      return false;
    }
  }

  /**
   * 滚到元素：已完整在视口里就不动（force 除外）；比视口还高的从顶部对齐。
   * reserve > 0（高亮时 = 气泡要占的竖直空间）：框和气泡合起来放得进一屏时，确保气泡放得下——放不下就把「气泡 + 框」
   * 整体居中滚动（气泡在上），否则居中滚动后气泡上下都没地方，只能贴视口底部压住框的一角。
   */
  function scrollToEl(el, force, reserve) {
    const r = el.getBoundingClientRect();
    const vh = innerHeight;
    const tall = r.height > vh * 0.8;
    const room = reserve > 0 && r.height + reserve + 24 <= vh;
    const bubbleFits = !room || r.top >= reserve || r.bottom + reserve <= vh;
    if (!force && !tall && r.top >= 24 && r.bottom <= vh - 24 && bubbleFits) return;
    const behavior = reducedMotion() ? 'auto' : 'smooth';
    if (!tall && room) {
      // scrollIntoView 按 scroll-margin 留白（嵌套滚动容器也对）；目标位置在调用时就算定，随即恢复页面元素原样式
      const style = el.getAttribute('style');
      el.style.scrollMarginTop = `${Math.round((vh - r.height - reserve) / 2 + reserve)}px`;
      el.scrollIntoView({ behavior, block: 'start', inline: 'nearest' });
      if (style === null) el.removeAttribute('style');
      else el.setAttribute('style', style);
      return;
    }
    el.scrollIntoView({ behavior, block: tall ? 'start' : 'center', inline: 'nearest' });
  }

  // ───────────────────────── 读页面 ─────────────────────────

  /** 内容模块（讲解时优先框这些「整块」）。 */
  function blocksOf() {
    const blocks = [];
    const seen = new Set();
    const collect = (nodes) => {
      for (const el of nodes) {
        if (blocks.length >= L.pageBlocks) return;
        if (seen.has(el) || el === document.body || el === document.documentElement || isOurs(el)) continue;
        if (!visible(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.height < 80 || r.width < 180) continue;
        const text = textOf(el);
        if (!text) continue;
        seen.add(el);
        blocks.push({ block: blockIdOf(el), heading: core.clip(headingOf(el), L.heading), text: core.truncate(text, L.blockText) });
      }
    };
    collect(document.querySelectorAll(BLOCK_SELECTOR));
    // 兜底：没有语义化标签的页面（纯 div 布局）扫 body 直接子级
    if (blocks.length === 0) collect(document.querySelectorAll('body > div, body > section'));
    return blocks;
  }

  /** 容器里的段落级元素（p / li / 引用 / pre / 图注 + 标题作分隔）；返回 [{el, text}]，不分配编号。 */
  function collectParagraphs(rootEl) {
    if (!rootEl || isOurs(rootEl)) return [];
    if (PARA_TAG.test(rootEl.tagName)) {
      const text = textOf(rootEl);
      return text ? [{ el: rootEl, text }] : [];
    }
    const out = [];
    const nodes = rootEl.querySelectorAll(PARA_SELECTOR);
    const n = Math.min(nodes.length, L.sectionScanMax);
    for (let i = 0; i < n; i++) {
      const el = nodes[i];
      if (isOurs(el)) continue;
      if (el.querySelector('p')) continue; // 嵌套去重：li 里的 p 只取内层
      if (!visible(el)) continue;
      const text = textOf(el);
      if (HEADING_TAG.test(el.tagName) ? !text : text.length < 20) continue;
      out.push({ el, text });
    }
    return out;
  }

  function interactiveOf() {
    const out = [];
    for (const el of document.querySelectorAll(CONTROL_SELECTOR)) {
      if (out.length >= L.interactive) break;
      if (isOurs(el) || !visible(el)) continue;
      const text = core.truncate(controlLabel(el), L.controlText);
      if (!text && !/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) continue;
      out.push({
        block: blockIdOf(el),
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute('type') || el.getAttribute('role') || '',
        text,
      });
    }
    return out;
  }

  function pageRead(args) {
    const out = {
      title: core.clip(document.title, 200),
      url: location.href,
      lang: document.documentElement.getAttribute('lang') || '',
      blocks: blocksOf(),
      paragraphs: collectParagraphs(mainRoot()).length,
    };
    if (core.flag(args.interactive)) out.interactive = interactiveOf();
    return out;
  }

  /** 页面里真实存在、可作为 section_read 容器的编号（≤10），给 block_not_found 带上。 */
  function sectionCandidates() {
    const out = [];
    for (const el of document.querySelectorAll(SECTION_CANDIDATE_SELECTOR)) {
      if (out.length >= L.sectionCandidates) break;
      if (isOurs(el) || !visible(el)) continue;
      const id = blockIdOf(el);
      if (!out.includes(id)) out.push(id);
    }
    if (out.length === 0) {
      for (const b of blocksOf()) {
        if (out.length >= L.sectionCandidates) break;
        if (!out.includes(b.block)) out.push(b.block);
      }
    }
    return out;
  }

  function sectionRead(args) {
    const b = core.optionalBlock(args.block);
    if (!b.ok) fail('bad_args', 'arg=block');
    let rootEl;
    if (b.value !== undefined) {
      rootEl = elementByBlock(b.value);
      if (!rootEl || isOurs(rootEl)) fail('block_not_found', `block=${b.value} candidates=${sectionCandidates().join(',')}`);
    } else {
      rootEl = mainRoot();
    }
    const full = core.flag(args.full);
    const all = collectParagraphs(rootEl);
    const page = core.clampPage(args.offset, args.limit, all.length);
    const items = all.slice(page.start, page.end).map(({ el, text }) => ({
      block: blockIdOf(el),
      tag: el.tagName.toLowerCase(),
      text: core.truncate(text, full ? L.sectionTextFull : L.sectionText),
    }));
    const res = {};
    if (b.value !== undefined) res.root = b.value;
    res.offset = page.offset;
    res.total = all.length;
    res.items = items;
    // 整页正文段落很少 = 页面很可能只有开头部分（如 arxiv HTML 版转换不完整）
    if (b.value === undefined && all.length < L.shortPage) res.note = 'short_page';
    return res;
  }

  // ───────────────────────── 高亮框 + 讲解气泡 ─────────────────────────

  /** @type {{steps: {block?: number, text?: string, note: string}[], index: number} | null} */
  let tour = null;
  /** 单点高亮（非导览）。 */
  let single = null;
  let currentEl = null;
  /** 用户拖动过气泡后，本步内保持手动位置（下一步恢复自动跟随）。 */
  let dragged = false;
  let ui = null;
  let repositionTimer = null;
  let movingTimer = null;
  let rafPending = false;

  function make(tag, cls) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    return el;
  }

  function scheduleReposition() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      reposition();
    });
  }

  function stopPageHandlers(e) {
    // 气泡上的点击 / 按键不冒泡给页面（页面的全局快捷键、点外关闭菜单等不被误触）
    e.stopPropagation();
  }

  function ensureUi() {
    if (ui && !ui.root.isConnected) destroyUi();
    if (ui) return ui;
    const root = make('div', CLS.root);
    const box = make('div', CLS.box);
    const bubble = make('div', CLS.bubble);
    bubble.setAttribute('role', 'dialog');
    bubble.setAttribute('aria-label', S.region);
    const head = make('div', CLS.head);
    head.title = S.dragHint;
    const mark = make('span', CLS.mark);
    const label = make('span', CLS.label);
    label.textContent = S.label;
    const counter = make('span', CLS.counter);
    head.append(mark, label, counter);
    const note = make('div', CLS.note);
    note.setAttribute('aria-live', 'polite');
    const actions = make('div', CLS.actions);
    bubble.append(head, note, actions);
    root.append(box, bubble);

    bubble.addEventListener('click', (e) => {
      e.stopPropagation();
      const target = e.target instanceof Element ? e.target.closest(`button[${ACT_ATTR}]`) : null;
      if (target) onBubbleAction(target.getAttribute(ACT_ATTR));
    });
    for (const type of ['pointerdown', 'mousedown', 'mouseup', 'pointerup', 'keydown', 'keyup', 'keypress']) {
      bubble.addEventListener(type, stopPageHandlers);
    }
    head.addEventListener('pointerdown', (e) => startDrag(e, bubble, head));

    document.documentElement.appendChild(root);
    window.addEventListener('scroll', scheduleReposition, { passive: true, capture: true });
    window.addEventListener('resize', scheduleReposition, { passive: true });
    repositionTimer = setInterval(tick, 400); // 兜底：页面布局漂移 + 发现自己已失效
    ui = { root, box, bubble, head, counter, note, actions };
    return ui;
  }

  function destroyUi() {
    if (repositionTimer) clearInterval(repositionTimer);
    repositionTimer = null;
    if (movingTimer) clearTimeout(movingTimer);
    movingTimer = null;
    window.removeEventListener('scroll', scheduleReposition, { capture: true });
    window.removeEventListener('resize', scheduleReposition);
    if (ui) ui.root.remove();
    ui = null;
  }

  function teardown() {
    tour = null;
    single = null;
    currentEl = null;
    destroyUi();
  }

  /**
   * 扩展被重新加载后，旧实例成了孤儿（收不到命令、按钮发不出事件），而新注入的实例可能落在另一个隔离世界里、
   * 看不到也拆不掉它——高亮遮罩和气泡就会一直挂在页面上。所以只要有界面在展示，旧实例自己每 400 ms 查一次，失效即拆。
   */
  function tick() {
    if (!alive()) {
      dispose();
      return;
    }
    reposition();
  }

  function dispose() {
    teardown();
    try {
      runtime.onMessage.removeListener(onMessage);
    } catch (_e) {
      /* 旧实例已失效 */
    }
  }

  function startDrag(e, bubble, head) {
    if (e.button !== 0) return;
    e.preventDefault();
    const rect = bubble.getBoundingClientRect();
    const dx = e.clientX - rect.left;
    const dy = e.clientY - rect.top;
    try {
      head.setPointerCapture(e.pointerId);
    } catch (_e) {
      /* 部分页面环境不支持 */
    }
    bubble.classList.add(CLS.dragging);
    const move = (ev) => {
      dragged = true;
      const vw = document.documentElement.clientWidth || innerWidth;
      bubble.style.left = `${Math.min(Math.max(0, ev.clientX - dx), Math.max(0, vw - 48))}px`;
      bubble.style.top = `${Math.min(Math.max(0, ev.clientY - dy), Math.max(0, innerHeight - 32))}px`;
    };
    const up = () => {
      head.removeEventListener('pointermove', move);
      head.removeEventListener('pointerup', up);
      head.removeEventListener('pointercancel', up);
      bubble.classList.remove(CLS.dragging);
    };
    head.addEventListener('pointermove', move);
    head.addEventListener('pointerup', up);
    head.addEventListener('pointercancel', up);
  }

  /** 框比目标外扩的留白、气泡与框的间距、气泡离视口边缘的最小距离（px）。 */
  const BOX_PAD = 6;
  const BUBBLE_GAP = 10;
  const VIEW_MARGIN = 8;

  /** 气泡放在框上方 / 下方要占的竖直空间。 */
  function bubbleReserve(u) {
    return (u.bubble.offsetHeight || 96) + BUBBLE_GAP + BOX_PAD + VIEW_MARGIN;
  }

  function reposition() {
    if (!ui || !currentEl) return;
    if (!currentEl.isConnected) {
      ui.box.style.display = 'none';
      return;
    }
    ui.box.style.display = '';
    const r = currentEl.getBoundingClientRect();
    const pad = BOX_PAD;
    ui.box.style.left = `${r.left - pad}px`;
    ui.box.style.top = `${r.top - pad}px`;
    ui.box.style.width = `${r.width + pad * 2}px`;
    ui.box.style.height = `${r.height + pad * 2}px`;
    const vw = document.documentElement.clientWidth || innerWidth;
    const vh = innerHeight;
    const margin = VIEW_MARGIN;
    const bw = ui.bubble.offsetWidth || 300;
    const bh = ui.bubble.offsetHeight || 96;
    const clampTop = (v) => Math.min(Math.max(margin, v), Math.max(margin, vh - bh - margin));
    const clampLeft = (v) => Math.min(Math.max(margin, v), Math.max(margin, vw - bw - margin));
    if (dragged) {
      // 手动位置也要留在视口里（窗口缩小时）
      ui.bubble.style.left = `${clampLeft(parseFloat(ui.bubble.style.left) || 0)}px`;
      ui.bubble.style.top = `${clampTop(parseFloat(ui.bubble.style.top) || 0)}px`;
      return;
    }
    // 上方优先（阅读自上而下，上面是读过的内容；放下面会盖住接着要读的段落和插入的译文），放不下换下方，
    // 都放不下（目标比视口还高）贴视口底部；始终夹在视口里，滚走了也点得到
    const gap = BUBBLE_GAP;
    const above = r.top - pad - gap - bh;
    const below = r.bottom + pad + gap;
    let top;
    if (above >= margin) top = above;
    else if (below + bh <= vh - margin) top = below;
    else top = vh - bh - margin * 2;
    ui.bubble.style.top = `${clampTop(top)}px`;
    ui.bubble.style.left = `${clampLeft(r.left - pad)}px`;
  }

  function button(act, text, variant) {
    const b = make('button', `${CLS.btn} ${CLS.btn}-${variant}`);
    b.type = 'button';
    b.setAttribute(ACT_ATTR, act);
    b.textContent = text;
    return b;
  }

  function renderBubble() {
    const step = core.tourCurrent(tour);
    if (step) {
      ui.counter.textContent = core.formatCounter(tour.index, tour.steps.length);
      ui.note.textContent = step.note || '';
      const buttons = [button('end', S.end, 'ghost')];
      if (tour.index > 0) buttons.push(button('prev', S.prev, 'secondary'));
      buttons.push(button('next', core.tourIsLast(tour) ? S.done : S.next, 'primary'));
      ui.actions.replaceChildren(...buttons);
    } else {
      ui.counter.textContent = '';
      ui.note.textContent = (single && single.note) || '';
      ui.actions.replaceChildren(button('ack', S.ack, 'primary'));
    }
  }

  function restartAnimation(el, cls) {
    el.classList.remove(cls);
    void el.offsetWidth; // 重启动画
    el.classList.add(cls);
  }

  /**
   * 换目标时才让框和气泡带过渡滑过去（约 400 ms）；平时不带过渡——否则用户滚动页面时框会拖在内容后面「游」，
   * 首次出现也会从视口左上角飞进来。
   */
  function setMoving(u, on) {
    if (movingTimer) clearTimeout(movingTimer);
    movingTimer = null;
    u.root.classList.remove(CLS.moving);
    if (!on) return;
    u.root.classList.add(CLS.moving);
    movingTimer = setTimeout(() => {
      movingTimer = null;
      if (ui) ui.root.classList.remove(CLS.moving);
    }, 420);
  }

  /** 框住目标（标题自动扩展到所在模块）并刷新气泡。 */
  function present(target) {
    const fresh = !ui || !ui.root.isConnected;
    const u = ensureUi();
    const shown = expandModule(target);
    const moving = !fresh && currentEl !== null && currentEl !== shown && !reducedMotion();
    currentEl = shown;
    dragged = false;
    renderBubble();
    scrollToEl(shown, false, bubbleReserve(u));
    setMoving(u, moving);
    reposition();
    setTimeout(reposition, 380); // 平滑滚动结束后校正
    restartAnimation(u.box, CLS.boxPop);
    if (fresh) restartAnimation(u.bubble, CLS.bubbleEnter);
  }

  function emit(name, data) {
    try {
      const p = runtime.sendMessage({ type: 'event', name, data: data || {} });
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (_e) {
      /* 扩展被禁用 / 重新加载 */
    }
  }

  /** 用户点气泡按钮——唯一会回发事件的路径。 */
  function onBubbleAction(act) {
    if (!alive()) {
      dispose(); // 孤儿实例：点了也发不出事件，至少把界面收掉
      return;
    }
    if (act === 'ack') {
      if (tour || !single) return;
      teardown();
      emit('highlight_ack', {});
      return;
    }
    if (!tour) return;
    const r = core.userTourAction(tour, act);
    if (r.event === null) return;
    if (r.event === 'tour_end') {
      teardown();
      emit('tour_end', {});
      return;
    }
    const step = core.tourCurrent(r.tour);
    const el = step ? resolveTarget(step.block, step.text) : null;
    if (!el) {
      // 目标没了（页面变了）：结束导览，让模型知道
      teardown();
      emit('tour_end', {});
      return;
    }
    tour = r.tour;
    present(el);
    emit('tour_step', { index: tour.index, total: tour.steps.length, block: step.block, note: step.note || '' });
  }

  // ───────────────────────── 命令：高亮 / 导览 ─────────────────────────

  function highlight(args) {
    const el = requireTarget(readTarget(args));
    const id = blockIdOf(el);
    const given = typeof args.note === 'string' ? args.note.trim() : '';
    const note = given ? core.truncate(given, L.note) : noteFor(el);
    tour = null;
    single = { block: id, note };
    present(el);
    return { block: id };
  }

  function startTour(args) {
    const normalized = core.normalizeSteps(args.steps);
    if (!normalized.ok) throw normalized.error;
    let steps = normalized.steps;
    if (steps.length === 0) {
      steps = core.buildAutoSteps(blocksOf());
      if (steps.length === 0) fail('block_not_found', 'auto_steps=0');
    }
    // 开导览前逐步定位：编号定住（文字兜底的步也换成编号，文字留作页面重绘后的二次兜底），缺讲解词的用目标标题 / 正文开头
    const missing = [];
    const elements = [];
    const resolved = steps.map((s, i) => {
      const el = resolveTarget(s.block, s.text);
      elements.push(el);
      if (!el) {
        missing.push(i);
        return s;
      }
      const step = { block: blockIdOf(el), note: s.note || noteFor(el) };
      if (s.text) step.text = s.text;
      return step;
    });
    if (missing.length) fail('block_not_found', `steps=${missing.join(',')}`);
    const next = core.createTour(resolved, args.start);
    single = null;
    tour = next;
    present(elements[next.index]);
    return core.tourSnapshot(tour);
  }

  function controlTour(args) {
    const action = typeof args.action === 'string' ? args.action : '';
    const r = core.tourControl(tour, action, args.index);
    if (!r.ok) throw r.error;
    if (r.ended) {
      teardown();
      return { active: false, ended: true };
    }
    const step = core.tourCurrent(r.tour);
    const el = resolveTarget(step.block, step.text);
    if (!el) fail('block_not_found', `block=${step.block}`); // 停在原步
    tour = r.tour;
    present(el);
    return core.tourSnapshot(tour);
  }

  // ───────────────────────── 命令：译文 ─────────────────────────

  function removeTranslationFor(id) {
    document.querySelectorAll(`.${CLS.trans}[${TRANS_FOR_ATTR}="${id}"]`).forEach((n) => n.remove());
  }

  function translateApply(args) {
    if (!Array.isArray(args.items)) fail('bad_args', 'arg=items');
    let applied = 0;
    for (const item of args.items.slice(0, L.translateItems)) {
      if (!item || typeof item !== 'object') continue;
      const id = core.parseBlockId(item.block);
      if (id === null) continue;
      const translation = typeof item.translation === 'string' ? core.truncate(item.translation.trim(), L.translation) : '';
      if (!translation) continue;
      const el = elementByBlock(id);
      if (!el || isOurs(el) || el === document.body || el === document.documentElement) continue;
      removeTranslationFor(id);
      const div = make('div', CLS.trans);
      div.setAttribute(TRANS_FOR_ATTR, String(id));
      div.textContent = translation;
      el.insertAdjacentElement('afterend', div);
      applied += 1;
    }
    return { applied };
  }

  function translateClear() {
    const nodes = document.querySelectorAll(`.${CLS.trans}`);
    nodes.forEach((n) => n.remove());
    return { removed: nodes.length };
  }

  // ───────────────────────── 命令：代操作 ─────────────────────────

  const NON_TEXT_INPUT = /^(hidden|submit|button|reset|checkbox|radio|file|image|range|color)$/;

  function isFillableField(el) {
    if (!el || el.disabled) return false;
    if (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return true;
    if (el.tagName === 'INPUT') return !NON_TEXT_INPUT.test((el.getAttribute('type') || 'text').toLowerCase());
    return !!el.isContentEditable;
  }

  /** 目标本身可填就填它；是 label 就填它关联的控件；否则填它里面第一个可填控件。 */
  function fillableOf(el) {
    if (isFillableField(el)) return el;
    if (el.tagName === 'LABEL' && isFillableField(el.control)) return el.control;
    for (const inner of el.querySelectorAll('input, textarea, select, [contenteditable="true"], [contenteditable=""]')) {
      if (isFillableField(inner)) return inner;
    }
    return null;
  }

  function setFieldValue(field, value) {
    try {
      field.focus({ preventScroll: true });
    } catch (_e) {
      /* 不可聚焦 */
    }
    const tag = field.tagName;
    if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
      field.textContent = value;
      field.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
      return;
    }
    let v = value;
    if (tag === 'SELECT') {
      const options = Array.from(field.options);
      const opt =
        options.find((o) => o.value === value) ||
        options.find((o) => core.normalizeSpace(o.text) === core.normalizeSpace(value));
      if (opt) v = opt.value;
    }
    // React 等受控组件：走原生 value setter 再派发 input / change
    const proto = tag === 'TEXTAREA' ? HTMLTextAreaElement.prototype : tag === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(field, v);
    else field.value = v;
    field.dispatchEvent(new Event('input', { bubbles: true }));
    field.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function clickLikeUser(el) {
    const opts = { bubbles: true, cancelable: true, composed: true, view: window, button: 0 };
    try {
      el.dispatchEvent(new PointerEvent('pointerdown', opts));
      el.dispatchEvent(new MouseEvent('mousedown', opts));
      el.dispatchEvent(new PointerEvent('pointerup', opts));
      el.dispatchEvent(new MouseEvent('mouseup', opts));
    } catch (_e) {
      /* 老环境没有 PointerEvent */
    }
    el.click();
  }

  function act(args) {
    const action = args.action;
    if (typeof action !== 'string' || ACT_ACTIONS.indexOf(action) < 0) fail('bad_args', 'arg=action');
    const el = requireTarget(readTarget(args));
    if (action === 'scroll_to') {
      scrollToEl(el, true);
      return { done: action, block: blockIdOf(el) };
    }
    if (action === 'click') {
      scrollToEl(el, false);
      clickLikeUser(el);
      return { done: action, block: blockIdOf(el) };
    }
    const field = fillableOf(el);
    if (!field) fail('bad_args', 'arg=block not_fillable');
    setFieldValue(field, args.value == null ? '' : String(args.value));
    return { done: action, block: blockIdOf(field) };
  }

  // ───────────────────────── 命令入口 ─────────────────────────

  const HANDLERS = {
    page_read: pageRead,
    section_read: sectionRead,
    highlight,
    highlight_clear: () => {
      teardown();
      return { ok: true };
    },
    tour: startTour,
    tour_control: controlTour,
    tour_state: () => core.tourSnapshot(tour),
    translate_apply: translateApply,
    translate_clear: translateClear,
    act,
  };

  function onMessage(msg, sender, sendResponse) {
    if (!msg || typeof msg !== 'object' || typeof msg.action !== 'string') return false;
    if (sender && sender.id && sender.id !== runtime.id) return false;
    const args = msg.args && typeof msg.args === 'object' && !Array.isArray(msg.args) ? msg.args : {};
    let res;
    if (!Object.prototype.hasOwnProperty.call(HANDLERS, msg.action)) {
      res = { error: core.makeError('unknown_action', `action=${core.clip(msg.action, 40)}`) };
    } else {
      try {
        res = HANDLERS[msg.action](args);
      } catch (e) {
        res = { error: core.toErrorPayload(e) };
      }
    }
    sendResponse(res === undefined ? null : res);
    return false; // 全部同步应答
  }

  runtime.onMessage.addListener(onMessage);

  window.__cpmoReadingInstalled = { alive, dispose };
})();
