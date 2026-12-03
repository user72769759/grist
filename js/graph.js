// 망(네트워크) 화면: 직접 만든 가벼운 힘 기반 배치 + 끌기·확대·연결

const SVG_NS = 'http://www.w3.org/2000/svg';
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

/**
 * @param {HTMLElement} root
 * @param {{
 *   renderNode: (node) => HTMLElement,
 *   onTap: (id: string|null) => void,
 *   onOpen: (id: string) => void,
 * }} opts
 */
export function createGraph(root, opts) {
  const world = document.createElement('div');
  world.className = 'graph-world';
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'graph-edges');
  const layer = document.createElement('div');
  layer.className = 'graph-nodes';
  world.append(svg, layer);
  root.append(world);

  let nodes = new Map();
  let edges = [];
  const view = { x: 0, y: 0, k: 1 };
  let alpha = 0;
  let raf = 0;
  let userMoved = false;
  let selected = null;
  let linkFrom = null;
  let marked = new Set();

  const applyView = () => {
    world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.k})`;
    root.style.setProperty('--zoom', view.k);
  };

  /* ---------- 데이터 ---------- */

  let fitPending = false;

  function setData({ nodes: list, edges: elist }, { refit = false } = {}) {
    const prev = nodes;
    nodes = new Map();
    layer.replaceChildren();

    for (const n of list) {
      const old = prev.get(n.id);
      const node = { ...n, x: old?.x, y: old?.y, vx: 0, vy: 0, held: false, isNew: !old };
      node.el = opts.renderNode(n);
      node.el.classList.add('gnode');
      node.el.dataset.gid = n.id;
      layer.append(node.el);
      nodes.set(n.id, node);
    }

    edges = elist
      .filter((e) => e.source !== e.target && nodes.has(e.source) && nodes.has(e.target))
      .map((e) => ({ ...e, s: nodes.get(e.source), t: nodes.get(e.target) }));

    // 처음 자리: 지정된 자리가 있으면 거기서, 없으면 이미 자리 잡은 이웃 곁에서
    for (const node of nodes.values()) {
      if (node.x == null && node.x0 != null) { node.x = node.x0; node.y = node.y0; }
    }
    for (const node of nodes.values()) {
      if (node.x != null) continue;
      const anchor = edges
        .map((e) => (e.s === node ? e.t : e.t === node ? e.s : null))
        .find((o) => o && o.x != null);
      const j = jitter(node.id);
      if (anchor) { node.x = anchor.x + j[0] * 90; node.y = anchor.y + j[1] * 90; }
      else { node.x = j[0] * 300; node.y = j[1] * 300; }
    }

    // 크기 재기 (충돌 반경)
    for (const node of nodes.values()) {
      node.w = node.el.offsetWidth || 60;
      node.h = node.el.offsetHeight || 40;
      node.r = Math.hypot(node.w, node.h) / 2 * 0.72 + 8;
    }

    svg.replaceChildren(...edges.map((e) => {
      const line = document.createElementNS(SVG_NS, 'line');
      line.setAttribute('class', `gedge gedge-${e.type}`);
      e.el = line;
      return line;
    }));

    const fresh = !prev.size;
    const changed = [...nodes.values()].some((n) => n.isNew) || prev.size !== nodes.size;
    if (fresh || refit) {
      alpha = 1;
      for (let i = 0; i < 260; i++) { tick(); alpha *= 0.985; } // 미리 거의 자리 잡게
      paint();
      fit(!fresh);
    } else if (changed && !userMoved) {
      fitPending = true;
    }
    heat(fresh || refit ? alpha : changed ? 0.3 : 0.1);
    paint();
    applyMarks();
  }

  function jitter(id) {
    let x = 2166136261;
    for (const c of id) x = Math.imul(x ^ c.charCodeAt(0), 16777619) >>> 0;
    const a = (x % 6283) / 1000;
    const r = 0.4 + ((x >>> 13) % 600) / 1000;
    return [Math.cos(a) * r, Math.sin(a) * r];
  }

  /* ---------- 배치 계산 ---------- */

  function tick() {
    const arr = [...nodes.values()];
    const n = arr.length;
    for (let i = 0; i < n; i++) {
      const a = arr[i];
      for (let j = i + 1; j < n; j++) {
        const b = arr[j];
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let d2 = dx * dx + dy * dy;
        if (d2 < 0.01) { dx = Math.random() - 0.5; dy = Math.random() - 0.5; d2 = 0.5; }
        const d = Math.sqrt(d2);
        // 서로 밀어내기
        const rep = (2600 * alpha) / Math.max(d2, 400);
        const fx = (dx / d) * rep;
        const fy = (dy / d) * rep;
        a.vx -= fx; a.vy -= fy; b.vx += fx; b.vy += fy;
        // 겹침 막기
        const min = a.r + b.r;
        if (d < min) {
          const push = ((min - d) / d) * 0.35;
          const px = dx * push;
          const py = dy * push;
          if (!a.held) { a.x -= px; a.y -= py; }
          if (!b.held) { b.x += px; b.y += py; }
        }
      }
    }
    // 연결선은 용수철
    for (const e of edges) {
      const dx = e.t.x - e.s.x;
      const dy = e.t.y - e.s.y;
      const d = Math.hypot(dx, dy) || 1;
      const rest = e.type === 'hub' ? 120 + e.s.r * 0.4 : 90 + (e.s.r + e.t.r) * 0.5;
      const k = e.type === 'hub' ? 0.035 : 0.06;
      const f = (d - rest) * k * alpha;
      const fx = (dx / d) * f;
      const fy = (dy / d) * f;
      e.s.vx += fx; e.s.vy += fy; e.t.vx -= fx; e.t.vy -= fy;
    }
    // 가운데로 살짝 당기기 + 움직이기
    for (const p of arr) {
      if (p.held) { p.vx = 0; p.vy = 0; continue; }
      p.vx -= p.x * 0.012 * alpha;
      p.vy -= p.y * 0.012 * alpha;
      p.vx *= 0.55;
      p.vy *= 0.55;
      p.x += clamp(p.vx, -40, 40);
      p.y += clamp(p.vy, -40, 40);
    }
  }

  function paint() {
    for (const p of nodes.values()) {
      p.el.style.transform = `translate(${p.x - p.w / 2}px, ${p.y - p.h / 2}px)`;
    }
    for (const e of edges) {
      e.el.setAttribute('x1', e.s.x.toFixed(1));
      e.el.setAttribute('y1', e.s.y.toFixed(1));
      e.el.setAttribute('x2', e.t.x.toFixed(1));
      e.el.setAttribute('y2', e.t.y.toFixed(1));
    }
  }

  function frame() {
    tick();
    paint();
    alpha *= 0.975;
    if (fitPending && alpha < 0.08) { fitPending = false; fit(true); }
    if (alpha > 0.004 || gesture?.type === 'node') raf = requestAnimationFrame(frame);
    else raf = 0;
  }

  function heat(a) {
    alpha = Math.max(alpha, a);
    if (!raf) raf = requestAnimationFrame(frame);
  }

  /* ---------- 보기 ---------- */

  function fit(animate = true) {
    if (!nodes.size) return;
    const rect = root.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity;
    for (const p of nodes.values()) {
      x0 = Math.min(x0, p.x - p.w / 2); x1 = Math.max(x1, p.x + p.w / 2);
      y0 = Math.min(y0, p.y - p.h / 2); y1 = Math.max(y1, p.y + p.h / 2);
    }
    const pad = rect.width < 600 ? 24 : 64;
    const bottom = opts.bottomInset ?? 0; // 아래 입력창 자리
    const usableH = Math.max(120, rect.height - bottom);
    const k = clamp(Math.min((rect.width - pad * 2) / (x1 - x0 || 1), (usableH - pad * 2) / (y1 - y0 || 1)), 0.2, 1.3);
    const target = {
      k,
      x: rect.width / 2 - ((x0 + x1) / 2) * k,
      y: usableH / 2 - ((y0 + y1) / 2) * k,
    };
    animateView(target, animate);
    userMoved = false;
  }

  function focus(id) {
    const p = nodes.get(id);
    if (!p) return;
    const rect = root.getBoundingClientRect();
    const k = Math.max(view.k, 0.9);
    animateView({ k, x: rect.width / 2 - p.x * k, y: rect.height / 2.4 - p.y * k }, true);
  }

  // 아래 창에 가려진 점을 보이는 곳으로 옮기기
  function reveal(id, bottomPx = 0) {
    const p = nodes.get(id);
    if (!p) return;
    const rect = root.getBoundingClientRect();
    const sx = p.x * view.k + view.x;
    const sy = p.y * view.k + view.y;
    const visibleH = rect.height - bottomPx;
    if (sy > 48 && sy < visibleH - 36 && sx > 40 && sx < rect.width - 40) return;
    animateView({
      k: view.k,
      x: sx < 40 || sx > rect.width - 40 ? rect.width / 2 - p.x * view.k : view.x,
      y: visibleH / 2 - p.y * view.k,
    }, true);
  }

  let viewAnim = 0;
  function animateView(target, animate) {
    cancelAnimationFrame(viewAnim);
    if (!animate) { Object.assign(view, target); applyView(); return; }
    const from = { ...view };
    const t0 = performance.now();
    const step = (now) => {
      const t = Math.min(1, (now - t0) / 380);
      const ease = 1 - (1 - t) ** 3;
      view.x = from.x + (target.x - from.x) * ease;
      view.y = from.y + (target.y - from.y) * ease;
      view.k = from.k + (target.k - from.k) * ease;
      applyView();
      if (t < 1) viewAnim = requestAnimationFrame(step);
    };
    viewAnim = requestAnimationFrame(step);
  }

  function zoomAt(px, py, factor) {
    const k = clamp(view.k * factor, 0.15, 3);
    const wx = (px - view.x) / view.k;
    const wy = (py - view.y) / view.k;
    view.k = k;
    view.x = px - wx * k;
    view.y = py - wy * k;
    applyView();
    userMoved = true;
  }

  function zoomBy(factor) {
    const rect = root.getBoundingClientRect();
    cancelAnimationFrame(viewAnim);
    zoomAt(rect.width / 2, rect.height / 2, factor);
  }

  /* ---------- 선택 표시 ---------- */

  function applyMarks() {
    const near = new Set();
    if (selected) {
      near.add(selected);
      for (const e of edges) {
        if (e.source === selected) near.add(e.target);
        if (e.target === selected) near.add(e.source);
      }
    }
    root.classList.toggle('has-selection', !!selected);
    root.classList.toggle('is-linking', !!linkFrom);
    for (const p of nodes.values()) {
      p.el.classList.toggle('selected', p.id === selected);
      p.el.classList.toggle('near', near.has(p.id));
      p.el.classList.toggle('link-from', p.id === linkFrom);
      p.el.classList.toggle('marked', marked.has(p.id));
    }
    for (const e of edges) {
      e.el.classList.toggle('hot', !!selected && (e.source === selected || e.target === selected));
    }
  }

  /* ---------- 손가락·마우스 ---------- */

  const pointers = new Map();
  let gesture = null;
  let lastTap = { id: null, t: 0 };

  const local = (e) => {
    const r = root.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  root.addEventListener('pointerdown', (e) => {
    if (e.button > 0) return;
    if (e.target.closest('.graph-ui')) return; // 위에 떠 있는 버튼들
    cancelAnimationFrame(viewAnim);
    root.setPointerCapture?.(e.pointerId);
    pointers.set(e.pointerId, local(e));

    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      if (gesture?.type === 'node') gesture.node.held = false;
      gesture = {
        type: 'pinch',
        d0: Math.hypot(a.x - b.x, a.y - b.y) || 1,
        k0: view.k,
        mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
        view0: { ...view },
        moved: true,
      };
      return;
    }
    if (pointers.size > 2) return;

    const el = e.target.closest('.gnode');
    const node = el ? nodes.get(el.dataset.gid) : null;
    const p = local(e);
    gesture = {
      type: node ? 'node' : 'pan',
      node,
      sx: p.x, sy: p.y,
      ox: node?.x, oy: node?.y,
      vx: view.x, vy: view.y,
      moved: false,
    };
  });

  root.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId) || !gesture) return;
    const p = local(e);
    pointers.set(e.pointerId, p);

    if (gesture.type === 'pinch') {
      if (pointers.size < 2) return;
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const k = clamp(gesture.k0 * (d / gesture.d0), 0.15, 3);
      const wx = (gesture.mid.x - gesture.view0.x) / gesture.view0.k;
      const wy = (gesture.mid.y - gesture.view0.y) / gesture.view0.k;
      view.k = k;
      view.x = mid.x - wx * k;
      view.y = mid.y - wy * k;
      applyView();
      userMoved = true;
      return;
    }

    const dx = p.x - gesture.sx;
    const dy = p.y - gesture.sy;
    if (!gesture.moved && Math.hypot(dx, dy) < 6) return;
    gesture.moved = true;

    if (gesture.type === 'node') {
      const n = gesture.node;
      n.held = true;
      n.x = gesture.ox + dx / view.k;
      n.y = gesture.oy + dy / view.k;
      root.classList.add('dragging');
      heat(0.25);
    } else {
      view.x = gesture.vx + dx;
      view.y = gesture.vy + dy;
      applyView();
      userMoved = true;
      root.classList.add('panning');
    }
  });

  const end = (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.delete(e.pointerId);
    const g = gesture;
    if (pointers.size > 0) {
      // 두 손가락 중 하나만 뗐을 때: 남은 손가락으로 이어서 이동
      if (g?.type === 'pinch') {
        const [rest] = [...pointers.values()];
        gesture = { type: 'pan', sx: rest.x, sy: rest.y, vx: view.x, vy: view.y, moved: true };
      }
      return;
    }
    gesture = null;
    root.classList.remove('dragging', 'panning');
    if (!g) return;
    if (g.type === 'node') {
      g.node.held = false;
      if (g.moved) { heat(0.2); return; }
    }
    if (g.moved || e.type === 'pointercancel') return;

    // 누르기
    const id = g.type === 'node' ? g.node.id : null;
    const now = performance.now();
    if (id && lastTap.id === id && now - lastTap.t < 360) {
      lastTap = { id: null, t: 0 };
      opts.onOpen(id);
      return;
    }
    lastTap = { id, t: now };
    opts.onTap(id);
  };
  root.addEventListener('pointerup', end);
  root.addEventListener('pointercancel', end);

  root.addEventListener('wheel', (e) => {
    e.preventDefault();
    cancelAnimationFrame(viewAnim);
    const p = local(e);
    if (e.ctrlKey || e.deltaMode === 1 || Math.abs(e.deltaY) >= 50 && e.deltaX === 0) {
      zoomAt(p.x, p.y, Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0018)));
    } else {
      // 트랙패드 두 손가락 쓸기는 이동
      view.x -= e.deltaX;
      view.y -= e.deltaY;
      applyView();
      userMoved = true;
    }
  }, { passive: false });

  new ResizeObserver(() => { if (!userMoved && nodes.size) fit(false); }).observe(root);

  applyView();

  return {
    setData,
    fit: () => fit(true),
    zoomBy,
    focus,
    reveal,
    setSelected(id) { selected = id; applyMarks(); },
    setLinkFrom(id) { linkFrom = id; applyMarks(); },
    setMarked(set) { marked = new Set(set); applyMarks(); },
    has: (id) => nodes.has(id),
  };
}
