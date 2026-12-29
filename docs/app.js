(() => {
  'use strict';

  const html = document.documentElement;
  const reduced =
    window.matchMedia &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const toastEl = document.getElementById('toast');
  const toastText = document.getElementById('toast-text');
  const toastUndo = document.getElementById('toast-undo');
  const toastLiveRegion = document.getElementById('toast-live-region');
  let toastTimer = null;
  let undoAction = null;

  function showToastPopover() {
    if (!toastEl || typeof toastEl.showPopover !== 'function') return;
    try {
      if (toastEl.matches(':popover-open')) toastEl.hidePopover();
      toastEl.showPopover();
    } catch {
      /* ignore if unsupported */
    }
  }
  function hideToastPopover() {
    if (!toastEl || typeof toastEl.hidePopover !== 'function') return;
    try {
      if (toastEl.matches(':popover-open')) toastEl.hidePopover();
    } catch {
      /* ignore if unsupported */
    }
  }
  function toast(msg, onUndo) {
    if (!toastEl || !toastText) return;
    toastText.textContent = msg;
    if (toastLiveRegion) {
      if (toastLiveRegion.textContent === msg) {
        toastLiveRegion.textContent = '';
      }
      toastLiveRegion.textContent = msg;
    }
    undoAction = typeof onUndo === 'function' ? onUndo : null;
    if (toastUndo) toastUndo.hidden = !undoAction;
    showToastPopover();
    toastEl.classList.add('is-visible');
    if (toastTimer) window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(
      () => {
        toastEl.classList.remove('is-visible');
        hideToastPopover();
        if (toastLiveRegion) toastLiveRegion.textContent = '';
        undoAction = null;
      },
      undoAction ? 4500 : 1800,
    );
  }
  toastUndo?.addEventListener('click', () => {
    if (undoAction) undoAction();
    undoAction = null;
    toastEl.classList.remove('is-visible');
    hideToastPopover();
  });

  // Shared native <dialog> modal lifecycle helpers
  const dialogOpeners = new WeakMap();
  const dialogFallbacks = new WeakMap();
  function openModalDialog(dialog, { opener, fallbackSelector } = {}) {
    if (!dialog || typeof dialog.showModal !== 'function') return;
    const trigger =
      opener instanceof HTMLElement
        ? opener
        : document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
    if (trigger) dialogOpeners.set(dialog, trigger);
    if (fallbackSelector) dialogFallbacks.set(dialog, fallbackSelector);
    if (!dialog.open) dialog.showModal();
    const initialFocus = dialog.querySelector(
      '.drawer-icon-btn, button, [href], input, [tabindex]:not([tabindex="-1"])',
    );
    if (initialFocus instanceof HTMLElement) initialFocus.focus();
  }
  function closeModalDialog(dialog) {
    if (!dialog || !dialog.open) return;
    dialog.close();
  }
  function bindModalDialog(dialog, closeBtn) {
    if (!dialog) return;
    closeBtn?.addEventListener('click', () => closeModalDialog(dialog));
    dialog.addEventListener('click', (e) => {
      if (e.target === dialog) closeModalDialog(dialog);
    });
    dialog.addEventListener('close', () => {
      const opener = dialogOpeners.get(dialog);
      dialogOpeners.delete(dialog);
      if (opener && opener.isConnected && !opener.hidden) {
        opener.focus();
        return;
      }
      const fallbackSel = dialogFallbacks.get(dialog);
      const fallback = fallbackSel ? document.querySelector(fallbackSel) : null;
      if (fallback instanceof HTMLElement) fallback.focus();
    });
  }

  function slide(box, pill, target) {
    if (!box || !pill || !target) return;
    if (!target.offsetWidth || !target.offsetHeight) return;
    pill.style.width = `${target.offsetWidth}px`;
    pill.style.height = `${target.offsetHeight}px`;
    pill.style.transform = `translate3d(${target.offsetLeft}px, ${target.offsetTop}px, 0)`;
    pill.style.opacity = '1';
    box.classList.add('has-slider');
  }

  // Reusable sliding pill initializer for all segmented controls & filter bars
  const pillGroups = [];
  document.querySelectorAll('.vault-filters, .seg-group').forEach((box) => {
    const pill = document.createElement('span');
    pill.className = 'seg-slider';
    pill.setAttribute('aria-hidden', 'true');
    box.insertBefore(pill, box.firstChild);
    const entry = { box, pill };
    pillGroups.push(entry);
  });
  function syncPillGroup(box) {
    const entry = pillGroups.find((g) => g.box === box);
    if (!entry) return;
    const active = entry.box.querySelector('.is-active');
    if (active) slide(entry.box, entry.pill, active);
  }
  function syncAllPillGroups() {
    pillGroups.forEach((entry) => {
      const active = entry.box.querySelector('.is-active');
      if (active) slide(entry.box, entry.pill, active);
    });
  }
  function animateRows(selector) {
    if (reduced) return;
    document.querySelectorAll(selector).forEach((row) => {
      if (row.hidden) return;
      row.classList.remove('is-entering');
      void row.offsetWidth;
      row.classList.add('is-entering');
    });
  }

  // Deterministic vector QR generator (pure SVG, zero external APIs)
  function renderQr(svgEl, seed) {
    if (!svgEl) return;
    svgEl.textContent = '';
    const ns = 'http://www.w3.org/2000/svg';
    const mk = (x, y, w, h, stroke) => {
      const r = document.createElementNS(ns, 'rect');
      r.setAttribute('x', x);
      r.setAttribute('y', y);
      r.setAttribute('width', w);
      r.setAttribute('height', h);
      r.setAttribute('rx', stroke ? '3' : '1');
      if (stroke) {
        r.setAttribute('fill', 'none');
        r.setAttribute('stroke', 'currentColor');
        r.setAttribute('stroke-width', '4');
      }
      svgEl.appendChild(r);
    };
    mk(4, 4, 18, 18, true);
    mk(9.5, 9.5, 7, 7, false);
    mk(42, 4, 18, 18, true);
    mk(47.5, 9.5, 7, 7, false);
    mk(4, 42, 18, 18, true);
    mk(9.5, 47.5, 7, 7, false);
    let h = seed * 2654435761;
    for (let gy = 0; gy < 7; gy++) {
      for (let gx = 0; gx < 7; gx++) {
        if ((gx < 3 && gy < 3) || (gx > 3 && gy < 3) || (gx < 3 && gy > 3))
          continue;
        h = (h * 1664525 + 1013904223) >>> 0;
        if ((h & 3) !== 0) mk(6 + gx * 8, 6 + gy * 8, 5.5, 5.5, false);
      }
    }
  }

  // Persistence helpers (safe under private mode / blocked storage)
  const PREFS_KEY = 'airbridge_site_prefs_v1';
  const STATE_KEY = 'airbridge_site_state_v1';
  function readJson(key) {
    try {
      const raw = window.localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }
  function writeJson(key, val) {
    try {
      window.localStorage.setItem(key, JSON.stringify(val));
    } catch {
      /* ignore */
    }
  }

  // Theme & Accents
  const ACCENTS = {
    blue: 'Sky Blue',
    indigo: 'Indigo',
    teal: 'Teal',
    emerald: 'Emerald',
    violet: 'Violet',
    amber: 'Amber',
    rose: 'Rose',
    slate: 'Graphite',
  };
  const SURFACES = ['default', 'soft', 'crisp'];
  const RADII = ['sharp', 'default', 'rounded'];
  const savedPrefs = readJson(PREFS_KEY);
  const prefs = {
    theme: savedPrefs?.theme === 'light' ? 'light' : 'dark',
    accent:
      savedPrefs?.accent && ACCENTS[savedPrefs.accent]
        ? savedPrefs.accent
        : 'blue',
    surface: SURFACES.includes(savedPrefs?.surface)
      ? savedPrefs.surface
      : 'default',
    radius: RADII.includes(savedPrefs?.radius) ? savedPrefs.radius : 'default',
  };
  let curAccent = prefs.accent;
  function syncPressedGroup(selector, isActiveFn) {
    document.querySelectorAll(selector).forEach((btn) => {
      const active = Boolean(isActiveFn(btn));
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }
  function savePrefs() {
    writeJson(PREFS_KEY, prefs);
  }
  function applyAccent(key, persist = true) {
    curAccent = ACCENTS[key] ? key : 'blue';
    prefs.accent = curAccent;
    html.setAttribute('data-accent', curAccent);
    const lbl = document.getElementById('accent-name');
    if (lbl) lbl.textContent = ACCENTS[curAccent];
    syncPressedGroup('.swatch', (b) => b.dataset.accent === curAccent);
    if (persist) savePrefs();
  }
  function applyTheme(mode, persist = true) {
    const d = mode !== 'light';
    prefs.theme = d ? 'dark' : 'light';
    html.classList.toggle('dark', d);
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute('content', d ? '#0B0B0D' : '#FFFFFF');
    applyAccent(curAccent, false);
    if (persist) savePrefs();
  }
  function applySurface(mode, persist = true) {
    const next = SURFACES.includes(mode) ? mode : 'default';
    prefs.surface = next;
    html.setAttribute('data-surface-style', next);
    syncPressedGroup('button[data-surface]', (x) => x.dataset.surface === next);
    syncAllPillGroups();
    if (persist) savePrefs();
  }
  function applyRadius(mode, persist = true) {
    const next = RADII.includes(mode) ? mode : 'default';
    prefs.radius = next;
    html.setAttribute('data-radius', next);
    syncPressedGroup('button[data-radius]', (x) => x.dataset.radius === next);
    syncAllPillGroups();
    if (persist) savePrefs();
  }

  // Top Dynamic Island drawer
  const shell = document.getElementById('island-shell');
  const expand = document.getElementById('island-expand');
  const drawer = document.getElementById('island-drawer');
  function setDrawerOpen(open, { restoreFocus = false } = {}) {
    if (!shell || !expand || !drawer) return;
    shell.classList.toggle('is-expanded', open);
    expand.setAttribute('aria-expanded', String(open));
    drawer.setAttribute('aria-hidden', String(!open));
    drawer.inert = !open;
    if (open) window.requestAnimationFrame(() => syncAllPillGroups());
    else if (restoreFocus) expand.focus();
  }
  setDrawerOpen(false);
  expand?.addEventListener('click', () => {
    setDrawerOpen(!shell.classList.contains('is-expanded'));
  });
  document.getElementById('theme-toggle')?.addEventListener('click', (e) => {
    const btn = e.currentTarget;
    if (!reduced) {
      btn.classList.remove('is-spinning');
      void btn.offsetWidth;
      btn.classList.add('is-spinning');
    }
    const next = html.classList.contains('dark') ? 'light' : 'dark';
    applyTheme(next);
    toast(next === 'light' ? 'Light mode' : 'Dark mode');
  });
  document.querySelectorAll('.swatch').forEach((b) =>
    b.addEventListener('click', () => {
      if (!reduced) {
        b.classList.remove('is-bounce');
        void b.offsetWidth;
        b.classList.add('is-bounce');
      }
      applyAccent(b.dataset.accent);
      toast(`${ACCENTS[curAccent]} accent`);
    }),
  );
  document.querySelectorAll('button[data-surface]').forEach((b) =>
    b.addEventListener('click', () => {
      applySurface(b.dataset.surface);
      toast(`Surface: ${b.textContent}`);
    }),
  );
  document.querySelectorAll('button[data-radius]').forEach((b) =>
    b.addEventListener('click', () => {
      applyRadius(b.dataset.radius);
      toast(`Corners: ${b.textContent}`);
    }),
  );

  // State for full interactive AirBridge sandbox
  const VFILTERS = ['all', 'file', 'folder', 'locked'];
  const DEMO_TABS = ['transfer', 'clipboard', 'chat', 'tools'];
  const TERM_TABS = ['standalone', 'source', 'docker', 'cli'];
  const DL_FILTERS = ['all', 'macos', 'windows', 'linux'];
  let state = null;
  function initialState() {
    return {
      encryptNext: false,
      vaultFilter: 'all',
      vaultQuery: '',
      vaultGrid: false,
      clipQuery: '',
      roomName: 'AirBridge Room',
      limit: 10,
      pendingDecision: 'pending',
      toggles: { pin: true, approval: true, e2ee: false },
      pin: '4829',
      activeChannel: 'all',
      activeDemoTab: 'transfer',
      activeTermTab: 'standalone',
      dlFilter: 'all',
      qsIp: '192.168.1.10',
      qsPort: '5050',
      peers: [
        {
          id: 'mac',
          name: 'MacBook Pro',
          os: 'macOS',
          bat: '94%',
          kind: 'laptop',
        },
        {
          id: 'iphone',
          name: 'iPhone 16',
          os: 'iOS Safari',
          bat: '82%',
          kind: 'phone',
        },
        {
          id: 'pixel',
          name: 'Pixel 9',
          os: 'Android',
          bat: '76%',
          kind: 'phone',
        },
      ],
      vault: [
        {
          id: 'v1',
          name: 'Brand-Kit',
          size: '352 KB',
          ext: 'FOLDER',
          kind: 'folder',
          locked: false,
          preview: 'Contains 2 files: logo-mark.svg, brand-tokens.css',
        },
        {
          id: 'v2',
          name: 'AirBridge-Notes.md',
          size: '18 KB',
          ext: 'MD',
          kind: 'file',
          locked: false,
          preview:
            '# AirBridge Notes\n\nZero cloud relays. Everything transfers over your local subnet.',
        },
      ],
      clips: [
        {
          id: 'c1',
          text: 'http://192.168.1.10:5050',
          meta: 'Link · MacBook Pro · Just now',
          imgUrl: null,
        },
        {
          id: 'c2',
          text: 'npm start',
          meta: 'Command · Pixel 9 · 1m ago',
          imgUrl: null,
        },
        {
          id: 'c3',
          text: 'Room PIN: 4829',
          meta: 'Snippet · iPhone 16 · 3m ago',
          imgUrl: null,
        },
      ],
      unread: { all: 0, mac: 0, iphone: 1, pixel: 0 },
      messages: {
        all: [
          {
            cls: 'in',
            from: 'iPhone 16',
            text: 'Ready on Wi-Fi. Drop the file whenever you are done.',
          },
          { cls: 'out', from: '', text: 'Sending right now over local LAN.' },
        ],
        mac: [
          {
            cls: 'in',
            from: 'MacBook Pro',
            text: 'Connected directly on 192.168.1.10.',
          },
        ],
        iphone: [
          {
            cls: 'in',
            from: 'iPhone 16',
            text: 'Hey! Can you share Brand-Kit when ready?',
          },
        ],
        pixel: [
          {
            cls: 'in',
            from: 'Pixel 9',
            text: 'Clipboard sync is working great here.',
          },
        ],
      },
      objectUrls: [],
    };
  }
  function loadState() {
    const base = initialState();
    const s = readJson(STATE_KEY);
    if (!s || typeof s !== 'object') return base;
    if (typeof s.encryptNext === 'boolean') base.encryptNext = s.encryptNext;
    if (VFILTERS.includes(s.vaultFilter)) base.vaultFilter = s.vaultFilter;
    if (typeof s.vaultGrid === 'boolean') base.vaultGrid = s.vaultGrid;
    if (typeof s.roomName === 'string' && s.roomName.trim())
      base.roomName = s.roomName.slice(0, 60);
    if (typeof s.limit === 'number' && Number.isFinite(s.limit))
      base.limit = Math.max(2, Math.min(50, Math.round(s.limit)));
    if (
      s.pendingDecision === 'pending' ||
      s.pendingDecision === 'approved' ||
      s.pendingDecision === 'denied'
    )
      base.pendingDecision = s.pendingDecision;
    if (s.toggles && typeof s.toggles === 'object') {
      if (typeof s.toggles.pin === 'boolean') base.toggles.pin = s.toggles.pin;
      if (typeof s.toggles.approval === 'boolean')
        base.toggles.approval = s.toggles.approval;
      if (typeof s.toggles.e2ee === 'boolean')
        base.toggles.e2ee = s.toggles.e2ee;
    }
    if (typeof s.pin === 'string' && /^\d{4}$/.test(s.pin)) base.pin = s.pin;
    if (DEMO_TABS.includes(s.activeDemoTab))
      base.activeDemoTab = s.activeDemoTab;
    if (TERM_TABS.includes(s.activeTermTab))
      base.activeTermTab = s.activeTermTab;
    if (DL_FILTERS.includes(s.dlFilter)) base.dlFilter = s.dlFilter;
    if (typeof s.qsIp === 'string' && s.qsIp.trim())
      base.qsIp = s.qsIp.trim().slice(0, 48);
    if (typeof s.qsPort === 'string' && s.qsPort.trim())
      base.qsPort = s.qsPort.trim().slice(0, 8);
    if (Array.isArray(s.peers)) {
      const validPeers = s.peers.filter(
        (p) => p && typeof p.id === 'string' && typeof p.name === 'string',
      );
      if (validPeers.length) base.peers = validPeers;
    }
    if (Array.isArray(s.vault)) {
      base.vault = s.vault.filter(
        (v) =>
          v &&
          typeof v.id === 'string' &&
          typeof v.name === 'string' &&
          !v.blobUrl &&
          !v.imgUrl,
      );
    }
    if (Array.isArray(s.clips)) {
      base.clips = s.clips
        .filter(
          (c) =>
            c &&
            typeof c.id === 'string' &&
            typeof c.text === 'string' &&
            !c.imgUrl,
        )
        .map((c) => ({ ...c, imgUrl: null }));
    }
    if (s.unread && typeof s.unread === 'object')
      base.unread = { ...base.unread, ...s.unread };
    if (s.messages && typeof s.messages === 'object')
      base.messages = { ...base.messages, ...s.messages };
    if (
      typeof s.activeChannel === 'string' &&
      (s.activeChannel === 'all' ||
        base.peers.some((p) => p.id === s.activeChannel))
    )
      base.activeChannel = s.activeChannel;
    return base;
  }
  function saveState() {
    if (!state) return;
    writeJson(STATE_KEY, {
      encryptNext: state.encryptNext,
      vaultFilter: state.vaultFilter,
      vaultGrid: state.vaultGrid,
      roomName: state.roomName,
      limit: state.limit,
      pendingDecision: state.pendingDecision,
      toggles: state.toggles,
      pin: state.pin,
      activeChannel: state.activeChannel,
      activeDemoTab: state.activeDemoTab,
      activeTermTab: state.activeTermTab,
      dlFilter: state.dlFilter,
      qsIp: state.qsIp,
      qsPort: state.qsPort,
      peers: state.peers,
      vault: state.vault.filter((v) => !v.blobUrl && !v.imgUrl),
      clips: state.clips.filter((c) => !c.imgUrl),
      unread: state.unread,
      messages: state.messages,
    });
  }
  state = loadState();

  function fmtSize(b) {
    if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
    if (b >= 1024) return `${Math.max(1, Math.round(b / 1024))} KB`;
    return `${b} B`;
  }

  // Renderers (safe DOM APIs only)
  const demoPeersEl = document.getElementById('demo-peers');
  function renderPeers() {
    const cnt = state.peers.length;
    document.getElementById('demo-peer-count').textContent = String(cnt);
    document.getElementById('nearby-count').textContent = String(cnt);
    if (!demoPeersEl) return;
    demoPeersEl.textContent = '';
    state.peers.forEach((peer) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'demo-peer apple-press';
      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '1.9');
      const r = document.createElementNS(ns, 'rect');
      if (peer.kind === 'laptop') {
        r.setAttribute('x', '2');
        r.setAttribute('y', '4');
        r.setAttribute('width', '20');
        r.setAttribute('height', '12');
        r.setAttribute('rx', '2');
      } else {
        r.setAttribute('x', '6');
        r.setAttribute('y', '2');
        r.setAttribute('width', '12');
        r.setAttribute('height', '20');
        r.setAttribute('rx', '2');
      }
      svg.appendChild(r);
      const txt = document.createElement('span');
      txt.className = 'demo-peer-txt';
      const st = document.createElement('strong');
      st.textContent = peer.name;
      const sp = document.createElement('span');
      sp.textContent = peer.os;
      txt.append(st, sp);
      const bat = document.createElement('span');
      bat.className = 'demo-bat';
      bat.textContent = peer.bat;
      btn.append(svg, txt, bat);
      btn.addEventListener('click', () => {
        btn.classList.add('is-pinged');
        toast(`Pinged ${peer.name}`);
        window.setTimeout(() => btn.classList.remove('is-pinged'), 800);
      });
      demoPeersEl.appendChild(btn);
    });
    renderChannels();
  }

  const demoVaultEl = document.getElementById('demo-vault');
  function renderVault() {
    if (!demoVaultEl) return;
    demoVaultEl.classList.toggle('is-grid', state.vaultGrid);
    const q = state.vaultQuery.toLowerCase();
    const list = state.vault.filter((item) => {
      if (state.vaultFilter === 'file' && item.kind !== 'file') return false;
      if (state.vaultFilter === 'folder' && item.kind !== 'folder')
        return false;
      if (state.vaultFilter === 'locked' && !item.locked) return false;
      if (q && !item.name.toLowerCase().includes(q)) return false;
      return true;
    });
    demoVaultEl.textContent = '';
    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'vault-empty';
      empty.textContent = 'No matching items in Shared Vault.';
      demoVaultEl.appendChild(empty);
      return;
    }
    list.forEach((item) => {
      const row = document.createElement('div');
      row.className = 'demo-vrow';
      const badge = document.createElement('span');
      badge.className = `demo-ext${item.locked ? ' is-locked' : item.kind === 'folder' ? ' is-folder' : ''}`;
      badge.textContent = item.locked
        ? 'LOCK'
        : item.kind === 'folder'
          ? 'DIR'
          : item.ext.slice(0, 4);
      const meta = document.createElement('div');
      meta.className = 'demo-vmeta';
      const nm = document.createElement('strong');
      nm.textContent = item.name;
      nm.title = item.name;
      const sub = document.createElement('span');
      sub.textContent = `${item.ext} · ${item.size}${item.locked ? ' · AES-256-GCM' : ''}`;
      meta.append(nm, sub);
      const acts = document.createElement('div');
      acts.className = 'demo-vactions';
      const pv = document.createElement('button');
      pv.type = 'button';
      pv.className = 'demo-vact apple-press';
      pv.textContent = 'Preview';
      pv.addEventListener('click', () => openPreview(item, pv));
      acts.appendChild(pv);
      if (item.blobUrl) {
        const sv = document.createElement('a');
        sv.href = item.blobUrl;
        sv.download = item.name;
        sv.className = 'demo-vact apple-press';
        sv.style.display = 'inline-flex';
        sv.style.alignItems = 'center';
        sv.textContent = 'Save';
        acts.appendChild(sv);
      }
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'demo-vact apple-press';
      rm.textContent = 'Remove';
      rm.addEventListener('click', () => {
        const idx = state.vault.indexOf(item);
        if (idx === -1) return;
        state.vault.splice(idx, 1);
        saveState();
        renderVault();
        toast(`Removed ${item.name}`, () => {
          state.vault.splice(idx, 0, item);
          saveState();
          renderVault();
        });
      });
      acts.appendChild(rm);
      row.append(badge, meta, acts);
      demoVaultEl.appendChild(row);
    });
  }

  const previewModal = document.getElementById('preview-modal');
  function openPreview(item, opener) {
    const body = document.getElementById('pv-body');
    document.getElementById('pv-title').textContent = item.name;
    document.getElementById('pv-meta').textContent =
      `${item.ext} · ${item.size}${item.locked ? ' · Encrypted (AES-256-GCM)' : ''}`;
    body.textContent = '';
    if (item.imgUrl) {
      const im = document.createElement('img');
      im.src = item.imgUrl;
      im.alt = item.name;
      body.appendChild(im);
    } else if (item.locked) {
      body.textContent =
        'Payload encrypted client-side with AES-256-GCM. Unlock with your passphrase to view contents in AirBridge.';
    } else {
      body.textContent =
        item.preview || `Local preview ready for ${item.name} (${item.size}).`;
    }
    openModalDialog(previewModal, {
      opener,
      fallbackSelector:
        '#demo-vault .demo-vact, #vault-view-toggle, #pick-files-btn',
    });
  }
  bindModalDialog(previewModal, document.getElementById('close-pv-modal'));

  // Confetti burst inside transfer card on arrival
  function fireDemoConfetti() {
    const box = document.getElementById('demo-confetti');
    if (!box || reduced) return;
    const cols = [
      getComputedStyle(html).getPropertyValue('--accent').trim() || '#60A5FA',
      '#10B981',
      '#FBBF24',
      '#FB7185',
    ];
    box.textContent = '';
    for (let i = 0; i < 12; i++) {
      const d = document.createElement('span');
      d.className = 'c-dot';
      const a = (Math.PI * 2 * i) / 12 + (Math.random() - 0.5) * 0.35;
      const r = 24 + Math.random() * 26;
      d.style.background = cols[i % cols.length];
      d.style.setProperty('--dx', `${Math.cos(a) * r}px`);
      d.style.setProperty('--dy', `${Math.sin(a) * r - 6}px`);
      box.appendChild(d);
    }
    window.setTimeout(() => {
      box.textContent = '';
    }, 720);
  }

  // Transfer runner
  const xferSlot = document.getElementById('demo-xfer-slot');
  const xferFill = document.getElementById('demo-xfer-fill');
  const xferPct = document.getElementById('demo-xfer-pct');
  let xferBusy = false;
  function queueTransfer(name, size, ext, kind, extra) {
    if (xferBusy || !xferSlot || !xferFill) return;
    xferBusy = true;
    const locked = Boolean(state.encryptNext || state.toggles.e2ee);
    xferSlot.hidden = false;
    document.getElementById('demo-xfer-ext').textContent = locked
      ? 'LOCK'
      : kind === 'folder'
        ? 'DIR'
        : ext.slice(0, 4);
    document.getElementById('demo-xfer-name').textContent = name;
    document.getElementById('demo-xfer-sub').textContent =
      `${size} · 124 MB/s${locked ? ' · AES-256-GCM' : ' · Local Wi-Fi'}`;
    let p = 10;
    xferFill.style.width = `${p}%`;
    xferFill.setAttribute('aria-valuenow', String(p));
    xferPct.textContent = `${p}%`;
    const t = window.setInterval(() => {
      p = Math.min(100, p + 15);
      xferFill.style.width = `${p}%`;
      xferFill.setAttribute('aria-valuenow', String(p));
      xferPct.textContent = p >= 100 ? 'Saved' : `${p}%`;
      if (p >= 100) {
        window.clearInterval(t);
        state.vault.unshift({
          id: `v-${Date.now()}`,
          name,
          size,
          ext,
          kind,
          locked,
          ...extra,
        });
        if (!extra?.blobUrl && !extra?.imgUrl) saveState();
        renderVault();
        fireDemoConfetti();
        toast(`Saved ${name}${locked ? ' (encrypted)' : ''}`);
        window.setTimeout(() => {
          xferSlot.hidden = true;
          xferBusy = false;
        }, 760);
      }
    }, 85);
  }

  function handleLocalFiles(files) {
    if (!files || !files.length) return;
    const f = files[0];
    const ext = (f.name.split('.').pop() || 'FILE').toUpperCase();
    const dlUrl = URL.createObjectURL(f);
    state.objectUrls.push(dlUrl);
    const extra = { blobUrl: dlUrl };
    if (f.type.startsWith('image/')) {
      extra.imgUrl = dlUrl;
    } else if (
      f.type.startsWith('text/') ||
      /\.(md|txt|json|js|ts|css)$/i.test(f.name)
    ) {
      f.slice(0, 2000)
        .text()
        .then((txt) => {
          extra.preview = txt;
        });
    }
    queueTransfer(f.name, fmtSize(f.size), ext, 'file', extra);
  }
  const fileInp = document.getElementById('real-file-input');
  document
    .getElementById('pick-files-btn')
    ?.addEventListener('click', () => fileInp?.click());
  fileInp?.addEventListener('change', (e) => {
    handleLocalFiles(e.target.files);
    e.target.value = '';
  });
  document.querySelectorAll('[data-sample]').forEach((b) =>
    b.addEventListener('click', () => {
      queueTransfer(
        b.dataset.sample,
        b.dataset.size,
        b.dataset.ext,
        b.dataset.ext === 'FOLDER' ? 'folder' : 'file',
      );
    }),
  );
  const dz = document.getElementById('demo-dropzone');
  if (dz) {
    ['dragenter', 'dragover'].forEach((ev) =>
      dz.addEventListener(ev, (e) => {
        e.preventDefault();
        dz.classList.add('is-dragover');
      }),
    );
    ['dragleave', 'drop'].forEach((ev) =>
      dz.addEventListener(ev, () => dz.classList.remove('is-dragover')),
    );
    dz.addEventListener('drop', (e) => {
      e.preventDefault();
      handleLocalFiles(e.dataTransfer?.files);
    });
  }
  const encChip = document.getElementById('dz-encrypt-chip');
  function syncEncryptUI() {
    const on = Boolean(state.encryptNext || state.toggles.e2ee);
    encChip?.classList.toggle('is-on', on);
    encChip?.setAttribute('aria-pressed', String(on));
    const sw = document.getElementById('tools-e2ee-switch');
    sw?.classList.toggle('is-on', on);
    sw?.setAttribute('aria-pressed', String(on));
  }
  encChip?.addEventListener('click', () => {
    state.encryptNext = !state.encryptNext;
    state.toggles.e2ee = state.encryptNext;
    syncEncryptUI();
    saveState();
    toast(`E2EE encryption ${state.encryptNext ? 'ON' : 'OFF'}`);
  });

  document.querySelectorAll('[data-vfilter]').forEach((b) =>
    b.addEventListener('click', () => {
      state.vaultFilter = b.dataset.vfilter;
      document.querySelectorAll('[data-vfilter]').forEach((x) => {
        const active = x === b;
        x.classList.toggle('is-active', active);
        x.setAttribute('aria-pressed', String(active));
      });
      syncPillGroup(b.closest('.vault-filters'));
      saveState();
      renderVault();
      animateRows('#demo-vault .demo-vrow');
    }),
  );
  document.getElementById('vault-search')?.addEventListener('input', (e) => {
    state.vaultQuery = e.target.value;
    renderVault();
  });
  document
    .getElementById('vault-view-toggle')
    ?.addEventListener('click', (e) => {
      state.vaultGrid = !state.vaultGrid;
      e.target.textContent = state.vaultGrid ? 'List' : 'Grid';
      saveState();
      renderVault();
    });

  // Clipboard renderer & paste image support
  const clipListEl = document.getElementById('demo-clip-list');
  function renderClips() {
    if (!clipListEl) return;
    const q = state.clipQuery.toLowerCase();
    const list = state.clips.filter(
      (c) => !q || c.text.toLowerCase().includes(q),
    );
    document.getElementById('clip-count-lbl').textContent =
      `${state.clips.length} items synced`;
    clipListEl.textContent = '';
    list.forEach((c) => {
      const el = document.createElement('div');
      el.className = 'demo-clip-item';
      if (c.imgUrl) {
        const im = document.createElement('img');
        im.src = c.imgUrl;
        im.alt = 'Pasted image';
        im.className = 'clip-thumb';
        el.appendChild(im);
      }
      const tx = document.createElement('div');
      tx.className = 'demo-clip-txt';
      const st = document.createElement('strong');
      st.textContent = c.text;
      const m = document.createElement('span');
      m.textContent = c.meta;
      tx.append(st, m);
      const acts = document.createElement('div');
      acts.className = 'demo-vactions';
      const cp = document.createElement('button');
      cp.type = 'button';
      cp.className = 'demo-vact apple-press';
      cp.textContent = 'Copy';
      cp.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(c.text);
        } catch {
          /* ignore */
        }
        cp.textContent = 'Copied';
        toast('Copied snippet');
        window.setTimeout(() => {
          cp.textContent = 'Copy';
        }, 1200);
      });
      const dl = document.createElement('button');
      dl.type = 'button';
      dl.className = 'demo-vact apple-press';
      dl.textContent = 'Delete';
      dl.addEventListener('click', () => {
        state.clips = state.clips.filter((x) => x.id !== c.id);
        saveState();
        renderClips();
        toast('Deleted clip');
      });
      acts.append(cp, dl);
      el.append(tx, acts);
      clipListEl.appendChild(el);
    });
  }
  document.getElementById('demo-clip-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const inp = document.getElementById('demo-clip-input');
    const txt = inp?.value.trim();
    if (!txt) return;
    inp.value = '';
    state.clips.unshift({
      id: `c-${Date.now()}`,
      text: txt,
      meta: 'Synced · This device · Just now',
      imgUrl: null,
    });
    saveState();
    renderClips();
    toast('Synced to clipboard');
  });
  document.getElementById('demo-clip-input')?.addEventListener('paste', (e) => {
    const items = Array.from(e.clipboardData?.items || []);
    const imgItem = items.find((it) => it.type.startsWith('image/'));
    if (!imgItem) return;
    const blob = imgItem.getAsFile();
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    state.objectUrls.push(url);
    state.clips.unshift({
      id: `c-${Date.now()}`,
      text: 'Pasted screenshot.png',
      meta: `Image · ${fmtSize(blob.size)} · Just now`,
      imgUrl: url,
    });
    renderClips();
    toast('Image synced to clipboard');
  });
  document.getElementById('clip-search')?.addEventListener('input', (e) => {
    state.clipQuery = e.target.value;
    renderClips();
  });

  // Chat (Broadcast + 1:1 peers + unread badge)
  const channelsEl = document.getElementById('chat-channels');
  const chatBodyEl = document.getElementById('demo-chat-body');
  function renderChannels() {
    if (!channelsEl) return;
    const totalUnread = Object.values(state.unread).reduce((a, b) => a + b, 0);
    const ub = document.getElementById('chat-unread-badge');
    if (ub) {
      ub.textContent = String(totalUnread);
      ub.hidden = totalUnread === 0;
    }
    channelsEl.textContent = '';
    const chans = [
      { id: 'all', name: 'Room Broadcast' },
      ...state.peers.map((p) => ({ id: p.id, name: p.name })),
    ];
    chans.forEach((ch) => {
      const isActive = state.activeChannel === ch.id;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `ch-btn${isActive ? ' is-active' : ''}`;
      b.setAttribute('aria-pressed', String(isActive));
      const nm = document.createElement('span');
      nm.textContent = ch.name;
      b.appendChild(nm);
      const u = state.unread[ch.id] || 0;
      if (u > 0) {
        const bd = document.createElement('span');
        bd.className = 'mini-badge';
        bd.textContent = String(u);
        b.appendChild(bd);
      }
      b.addEventListener('click', () => {
        state.activeChannel = ch.id;
        state.unread[ch.id] = 0;
        saveState();
        renderChannels();
        renderChat();
      });
      channelsEl.appendChild(b);
    });
  }
  function renderChat() {
    if (!chatBodyEl) return;
    const chName =
      state.activeChannel === 'all'
        ? 'Room Broadcast'
        : state.peers.find((p) => p.id === state.activeChannel)?.name || 'Peer';
    document.getElementById('active-channel-title').textContent = chName;
    document.getElementById('active-channel-sub').textContent =
      state.activeChannel === 'all'
        ? `${state.peers.length} devices online`
        : 'Direct 1:1 channel';
    chatBodyEl.textContent = '';
    const msgs = state.messages[state.activeChannel] || [];
    msgs.forEach((m) => {
      const d = document.createElement('div');
      d.className = `d-msg ${m.cls}`;
      if (m.from) {
        const s = document.createElement('strong');
        s.textContent = m.from;
        d.appendChild(s);
      }
      d.appendChild(document.createTextNode(m.text));
      chatBodyEl.appendChild(d);
    });
    chatBodyEl.scrollTop = chatBodyEl.scrollHeight;
  }
  function makeTypingBubble(cls) {
    const d = document.createElement('div');
    d.className = cls;
    const dots = document.createElement('span');
    dots.className = 'typing-dots';
    dots.append(
      document.createElement('i'),
      document.createElement('i'),
      document.createElement('i'),
    );
    d.appendChild(dots);
    return d;
  }
  function sendDemoChat(txt) {
    const ch = state.activeChannel;
    if (!state.messages[ch]) state.messages[ch] = [];
    state.messages[ch].push({ cls: 'out', from: '', text: txt });
    saveState();
    renderChat();
    const typing = makeTypingBubble('d-msg in');
    chatBodyEl?.appendChild(typing);
    if (chatBodyEl) chatBodyEl.scrollTop = chatBodyEl.scrollHeight;
    const replyFrom =
      ch === 'all'
        ? 'iPhone 16'
        : state.peers.find((p) => p.id === ch)?.name || 'Peer';
    window.setTimeout(() => {
      typing.remove();
      state.messages[ch].push({
        cls: 'in',
        from: replyFrom,
        text: `Received "${txt.slice(0, 32)}" over local Wi-Fi.`,
      });
      if (state.activeChannel === ch) renderChat();
      else {
        state.unread[ch] = (state.unread[ch] || 0) + 1;
        renderChannels();
      }
      saveState();
    }, 460);
  }
  document.getElementById('demo-chat-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const inp = document.getElementById('demo-chat-input');
    const t = inp?.value.trim();
    if (!t) return;
    inp.value = '';
    sendDemoChat(t);
  });
  document
    .getElementById('chat-attach-btn')
    ?.addEventListener('click', () =>
      sendDemoChat('Attached Brand-Kit.zip (352 KB)'),
    );
  const ringBanner = document.getElementById('ring-banner');
  document.getElementById('demo-ring-btn')?.addEventListener('click', () => {
    ringBanner.hidden = false;
    toast('Ringing nearby devices');
  });
  document.getElementById('ring-stop-btn')?.addEventListener('click', () => {
    ringBanner.hidden = true;
  });

  // Tools
  document.getElementById('room-name-input')?.addEventListener('input', (e) => {
    state.roomName = e.target.value.trim() || 'AirBridge Room';
    document.getElementById('demo-room-label').textContent = state.roomName;
    saveState();
  });
  document.getElementById('limit-dec')?.addEventListener('click', () => {
    state.limit = Math.max(2, state.limit - 1);
    document.getElementById('room-limit-val').textContent = String(state.limit);
    saveState();
  });
  document.getElementById('limit-inc')?.addEventListener('click', () => {
    state.limit = Math.min(50, state.limit + 1);
    document.getElementById('room-limit-val').textContent = String(state.limit);
    saveState();
  });
  const pendingReq = document.getElementById('pending-req');
  document.getElementById('approve-peer-btn')?.addEventListener('click', () => {
    if (!state.peers.find((p) => p.id === 'ipad')) {
      state.peers.push({
        id: 'ipad',
        name: 'iPad Air',
        os: 'iPadOS',
        bat: '91%',
        kind: 'phone',
      });
      state.messages.ipad = [
        {
          cls: 'in',
          from: 'iPad Air',
          text: 'Thanks for approving! Joined the room.',
        },
      ];
      renderPeers();
    }
    state.pendingDecision = 'approved';
    pendingReq.hidden = true;
    saveState();
    toast('Approved iPad Air');
  });
  document.getElementById('deny-peer-btn')?.addEventListener('click', () => {
    state.pendingDecision = 'denied';
    pendingReq.hidden = true;
    saveState();
    toast('Denied iPad Air');
  });
  document.querySelectorAll('[data-demo-toggle]').forEach((sw) =>
    sw.addEventListener('click', () => {
      const k = sw.dataset.demoToggle;
      const on = !state.toggles[k];
      state.toggles[k] = on;
      if (k === 'e2ee') state.encryptNext = on;
      sw.classList.toggle('is-on', on);
      sw.setAttribute('aria-pressed', String(on));
      syncEncryptUI();
      saveState();
      toast(`${k.toUpperCase()}: ${on ? 'ON' : 'OFF'}`);
    }),
  );
  const pinBoxes = Array.from(document.querySelectorAll('.demo-pin-box'));
  pinBoxes.forEach((box, idx) => {
    box.addEventListener('input', () => {
      box.value = box.value.replace(/\D/g, '').slice(0, 1);
      state.pin = pinBoxes.map((b) => b.value || '0').join('');
      saveState();
      if (!reduced) {
        box.classList.remove('is-typed');
        void box.offsetWidth;
        box.classList.add('is-typed');
      }
      if (box.value && pinBoxes[idx + 1]) pinBoxes[idx + 1].focus();
    });
    box.addEventListener('keydown', (e) => {
      if (e.key === 'Backspace' && !box.value && pinBoxes[idx - 1])
        pinBoxes[idx - 1].focus();
    });
  });

  // Inner Demo Tabs
  const demoBox = document.getElementById('demo-tablist');
  const demoSlider = document.getElementById('demo-slider');
  const demoTabs = Array.from(document.querySelectorAll('.demo-tab'));
  const demoPanels = Array.from(document.querySelectorAll('.demo-panel'));
  function updateDemoTabFades() {
    if (!demoBox) return;
    const maxScroll = demoBox.scrollWidth - demoBox.clientWidth;
    if (maxScroll <= 2) {
      demoBox.classList.remove('fade-left', 'fade-right');
      return;
    }
    demoBox.classList.toggle('fade-left', demoBox.scrollLeft > 2);
    demoBox.classList.toggle('fade-right', demoBox.scrollLeft < maxScroll - 2);
  }
  function syncDemoSlider(target) {
    if (!demoBox || !demoSlider || !target) return;
    if (!target.offsetWidth || !target.offsetHeight) return;
    const left = target.offsetLeft;
    const top = target.offsetTop;
    demoSlider.style.width = `${target.offsetWidth}px`;
    demoSlider.style.height = `${target.offsetHeight}px`;
    demoSlider.style.transform = `translate3d(${left}px, ${top}px, 0)`;
    demoSlider.style.opacity = '1';
    demoBox.classList.add('has-slider');
  }
  demoBox?.addEventListener('scroll', updateDemoTabFades, { passive: true });
  function setDemoTab(key, persist = true) {
    const next = DEMO_TABS.includes(key) ? key : 'transfer';
    state.activeDemoTab = next;
    let active = null;
    demoTabs.forEach((t) => {
      const m = t.dataset.demo === next;
      t.classList.toggle('is-active', m);
      t.setAttribute('aria-selected', String(m));
      if (m) active = t;
    });
    demoPanels.forEach((p) => {
      p.hidden = p.dataset.demoPanel !== next;
    });
    if (next === 'chat') {
      state.unread[state.activeChannel] = 0;
      renderChannels();
      renderChat();
    }
    if (persist) saveState();
    if (active) {
      if (persist && typeof active.scrollIntoView === 'function') {
        active.scrollIntoView({ inline: 'nearest', block: 'nearest' });
      }
      window.requestAnimationFrame(() => {
        syncDemoSlider(active);
        updateDemoTabFades();
      });
    }
  }
  demoTabs.forEach((t) =>
    t.addEventListener('click', () => setDemoTab(t.dataset.demo)),
  );

  // Pair Modal
  const pairModal = document.getElementById('pair-modal');
  let pairProto = 'http',
    pairHost = 'ip';
  function updatePairUrl() {
    const ip = document.getElementById('qs-ip')?.value.trim() || '192.168.1.10';
    const port =
      pairProto === 'https'
        ? '5443'
        : document.getElementById('qs-port')?.value.trim() || '5050';
    const host = pairHost === 'local' ? 'airbridge-host.local' : ip;
    const url = `${pairProto}://${host}:${port}`;
    document.getElementById('pair-url-display').textContent = url;
    document.getElementById('demo-bar-url').textContent = url;
    const modalQrSvg = document.getElementById('modal-qr-svg');
    if (modalQrSvg) {
      modalQrSvg.setAttribute(
        'aria-label',
        `QR code to join AirBridge room at ${url}`,
      );
    }
    renderQr(modalQrSvg, url.length + (pairProto === 'https' ? 7 : 3));
  }
  const openPairBtn = document.getElementById('open-pair-modal');
  const mobilePairBtn = document.getElementById('mobile-pair-btn');
  function openPairModal(opener, fallbackSelector = '#open-pair-modal') {
    if (!pairModal) return;
    updatePairUrl();
    openModalDialog(pairModal, { opener, fallbackSelector });
    window.requestAnimationFrame(() => syncAllPillGroups());
  }
  openPairBtn?.addEventListener('click', () =>
    openPairModal(openPairBtn, '#open-pair-modal'),
  );
  mobilePairBtn?.addEventListener('click', () =>
    openPairModal(mobilePairBtn, '#mobile-pair-btn'),
  );
  bindModalDialog(pairModal, document.getElementById('close-pair-modal'));
  document.querySelectorAll('[data-pair-mode]').forEach((b) =>
    b.addEventListener('click', () => {
      syncPressedGroup('[data-pair-mode]', (x) => x === b);
      syncPillGroup(b.closest('.seg-group'));
      const qr = b.dataset.pairMode === 'qr';
      document.getElementById('pair-qr-pane').hidden = !qr;
      document.getElementById('pair-code-pane').hidden = qr;
    }),
  );
  document.querySelectorAll('[data-pair-proto]').forEach((b) =>
    b.addEventListener('click', () => {
      pairProto = b.dataset.pairProto;
      syncPressedGroup('[data-pair-proto]', (x) => x === b);
      syncPillGroup(b.closest('.seg-group'));
      updatePairUrl();
    }),
  );
  document.querySelectorAll('[data-pair-host]').forEach((b) =>
    b.addEventListener('click', () => {
      pairHost = b.dataset.pairHost;
      syncPressedGroup('[data-pair-host]', (x) => x === b);
      syncPillGroup(b.closest('.seg-group'));
      updatePairUrl();
    }),
  );
  const pairCopyBtn = document.getElementById('pair-copy-btn');
  const pairCopyStatus = document.getElementById('pair-copy-status');
  let pairCopyTimer = null;
  pairCopyBtn?.addEventListener('click', () => {
    const url = document.getElementById('pair-url-display').textContent;
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(url).catch(() => {
        /* ignore */
      });
    }
    const msg = `Copied ${url}`;
    pairCopyBtn.textContent = 'Copied join link';
    if (pairCopyStatus) pairCopyStatus.textContent = msg;
    if (pairCopyTimer) window.clearTimeout(pairCopyTimer);
    pairCopyTimer = window.setTimeout(() => {
      pairCopyBtn.textContent = 'Copy join link';
      if (pairCopyStatus) pairCopyStatus.textContent = '';
    }, 1800);
    toast(msg);
  });

  function syncControlsFromState() {
    if (pendingReq) pendingReq.hidden = state.pendingDecision !== 'pending';
    const rnInp = document.getElementById('room-name-input');
    if (rnInp) rnInp.value = state.roomName;
    const rnLbl = document.getElementById('demo-room-label');
    if (rnLbl) rnLbl.textContent = state.roomName;
    const rlVal = document.getElementById('room-limit-val');
    if (rlVal) rlVal.textContent = String(state.limit);
    pinBoxes.forEach((b, i) => {
      b.value = state.pin[i] || '0';
    });
    document.querySelectorAll('[data-demo-toggle]').forEach((sw) => {
      const k = sw.dataset.demoToggle;
      const on = Boolean(state.toggles[k]);
      sw.classList.toggle('is-on', on);
      sw.setAttribute('aria-pressed', String(on));
    });
    const vt = document.getElementById('vault-view-toggle');
    if (vt) vt.textContent = state.vaultGrid ? 'List' : 'Grid';
    document.querySelectorAll('[data-vfilter]').forEach((x) => {
      const active = x.dataset.vfilter === state.vaultFilter;
      x.classList.toggle('is-active', active);
      x.setAttribute('aria-pressed', String(active));
    });
    const ipInp = document.getElementById('qs-ip');
    const portInp = document.getElementById('qs-port');
    if (ipInp) ipInp.value = state.qsIp;
    if (portInp) portInp.value = state.qsPort;
    applyDlFilter(state.dlFilter, false);
    syncAllPillGroups();
    syncEncryptUI();
  }

  // Reset Demo (clears saved sandbox edits, keeps site theme/accent preferences)
  document.getElementById('reset-demo-btn')?.addEventListener('click', () => {
    state.objectUrls.forEach((u) => URL.revokeObjectURL(u));
    try {
      window.localStorage.removeItem(STATE_KEY);
    } catch {
      /* ignore */
    }
    state = initialState();
    if (ringBanner) ringBanner.hidden = true;
    const vs = document.getElementById('vault-search');
    const cs = document.getElementById('clip-search');
    if (vs) vs.value = '';
    if (cs) cs.value = '';
    syncControlsFromState();
    renderPeers();
    renderVault();
    renderClips();
    renderChat();
    setDemoTab('transfer', false);
    setTerm('standalone', false);
    updatePairUrl();
    toast('Demo reset');
  });

  // Interactive Bento Widgets
  let bentoPct = 48,
    bentoPaused = false;
  const bentoBar = document.getElementById('live-xfer-bar');
  const bentoPctEl = document.getElementById('live-xfer-pct');
  const bentoMeta = document.getElementById('live-xfer-meta');
  if (!reduced && bentoBar) {
    window.setInterval(() => {
      if (document.hidden || bentoPaused) return;
      bentoPct = bentoPct >= 100 ? 10 : bentoPct + 4;
      bentoBar.style.width = `${bentoPct}%`;
      bentoBar.setAttribute('aria-valuenow', String(bentoPct));
      bentoPctEl.textContent = bentoPct >= 100 ? 'Saved' : `${bentoPct}%`;
      bentoMeta.textContent =
        bentoPct >= 100
          ? '128 MB · Delivered locally'
          : `128 MB · ${112 + (bentoPct % 14)} MB/s · Local LAN`;
    }, 180);
  }
  document.getElementById('bento-pause-btn')?.addEventListener('click', (e) => {
    bentoPaused = !bentoPaused;
    e.target.textContent = bentoPaused ? 'Resume' : 'Pause';
  });
  document.getElementById('bento-replay-btn')?.addEventListener('click', () => {
    bentoPct = 0;
    bentoPaused = false;
    if (bentoBar) {
      bentoBar.style.width = '0%';
      bentoBar.setAttribute('aria-valuenow', '0');
    }
    if (bentoPctEl) bentoPctEl.textContent = '0%';
    document.getElementById('bento-pause-btn').textContent = 'Pause';
  });

  let qrSeed = 11;
  renderQr(document.getElementById('bento-qr-svg'), qrSeed);
  document.getElementById('bento-qr-rotate')?.addEventListener('click', () => {
    qrSeed += 5;
    renderQr(document.getElementById('bento-qr-svg'), qrSeed);
    toast('Rotated QR ticket');
  });
  document
    .getElementById('bento-qr-copy')
    ?.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText('http://192.168.1.10:5050');
      } catch {
        /* ignore */
      }
      toast('Copied join URL');
    });

  document.getElementById('bento-pin-btn')?.addEventListener('click', () => {
    const inp = document.getElementById('bento-pin-input');
    const val = inp?.value.trim();
    const st = document.getElementById('bento-pin-status');
    if (val === state.pin) {
      st.textContent = `Unlocked · Matches ${state.pin}`;
      st.style.color = 'var(--green)';
      toast('Room PIN verified');
    } else {
      st.textContent = `Wrong PIN (try ${state.pin})`;
      st.style.color = 'var(--rose)';
      inp?.classList.remove('pin-shake');
      void inp?.offsetWidth;
      inp?.classList.add('pin-shake');
      toast('PIN mismatch');
    }
  });

  const bentoFeed = document.getElementById('bento-chat-feed');
  document.querySelectorAll('[data-quick-say]').forEach((b) =>
    b.addEventListener('click', () => {
      const msg = b.dataset.quickSay;
      const d = document.createElement('div');
      d.className = 'mini-msg out';
      d.textContent = msg;
      bentoFeed.appendChild(d);
      bentoFeed.scrollTop = bentoFeed.scrollHeight;
      state.messages.all.push({ cls: 'out', from: '', text: msg });
      saveState();
      if (state.activeChannel === 'all') renderChat();
      toast('Sent to Room Broadcast');
    }),
  );

  // Download OS filter
  function applyDlFilter(f, persist = true) {
    const next = DL_FILTERS.includes(f) ? f : 'all';
    state.dlFilter = next;
    document.querySelectorAll('[data-dlfilter]').forEach((x) => {
      const active = x.dataset.dlfilter === next;
      x.classList.toggle('is-active', active);
      x.setAttribute('aria-pressed', String(active));
    });
    syncPillGroup(document.getElementById('dl-filters'));
    document.querySelectorAll('.dl-card .vault-row').forEach((r) => {
      r.hidden = next !== 'all' && r.dataset.osCat !== next;
    });
    document.querySelectorAll('.gatekeeper-card[data-os-cat]').forEach((c) => {
      c.hidden = next !== 'all' && c.dataset.osCat !== next;
    });
    if (persist) {
      animateRows('.dl-card .vault-row');
      saveState();
    }
  }
  document
    .querySelectorAll('[data-dlfilter]')
    .forEach((b) =>
      b.addEventListener('click', () => applyDlFilter(b.dataset.dlfilter)),
    );

  // Quickstart terminal with live IP/Port
  const termBox = document.getElementById('term-tablist');
  const termSlider = document.getElementById('term-slider');
  const termTabs = Array.from(document.querySelectorAll('.term-tab'));
  const termCode = document.getElementById('term-code');
  const termNote = document.getElementById('term-note');
  let curTerm = 'standalone';
  function getCmds() {
    const ip = document.getElementById('qs-ip')?.value.trim() || '192.168.1.10';
    const port = document.getElementById('qs-port')?.value.trim() || '5050';
    return {
      standalone: {
        code: '# macOS (Apple Silicon)\ntar -xf AirBridge-v1.2.0-macos-arm64.tar.xz\n./AirBridge-macos-arm64\n\n# Linux (x64)\ntar -xf AirBridge-v1.2.0-linux-x64.tar.xz\n./AirBridge-linux-x64',
        note: `Opens on http://${ip}:${port} and saves files to ~/Downloads/AirBridge.`,
      },
      source: {
        code: 'git clone https://github.com/ursishant/airbridge.git\ncd airbridge\nnpm start',
        note: 'Requires Node.js >= 20. Optional macOS service: ./install-service.sh.',
      },
      docker: {
        code: `docker run -d --name airbridge \\\n  --network host \\\n  -e PORT=${port} \\\n  -v "$HOME/Downloads/AirBridge:/app/uploads" \\\n  ghcr.io/ursishant/airbridge:latest`,
        note: 'Host networking exposes LAN discovery and mDNS automatically.',
      },
      cli: {
        code: `airbridge send ./video.mp4 --url http://${ip}:${port}\nairbridge clipboard "https://example.com"\nairbridge peers --url http://${ip}:${port} --pin ${state.pin}`,
        note: 'Uses your live Room PIN, IP, and port from the sandbox above.',
      },
    };
  }
  function setTerm(k, persist = true) {
    curTerm = TERM_TABS.includes(k) ? k : 'standalone';
    state.activeTermTab = curTerm;
    const e = getCmds()[curTerm];
    termCode.textContent = e.code;
    termNote.textContent = e.note;
    let active = null;
    termTabs.forEach((t) => {
      const m = t.dataset.term === curTerm;
      t.classList.toggle('is-active', m);
      t.setAttribute('aria-selected', String(m));
      if (m) active = t;
    });
    if (persist) saveState();
    if (active) slide(termBox, termSlider, active);
  }
  termTabs.forEach((t) =>
    t.addEventListener('click', () => setTerm(t.dataset.term)),
  );
  document.getElementById('qs-ip')?.addEventListener('input', (e) => {
    state.qsIp = e.target.value.trim() || '192.168.1.10';
    saveState();
    setTerm(curTerm, false);
    updatePairUrl();
  });
  document.getElementById('qs-port')?.addEventListener('input', (e) => {
    state.qsPort = e.target.value.trim() || '5050';
    saveState();
    setTerm(curTerm, false);
    updatePairUrl();
  });
  document.getElementById('copy-term')?.addEventListener('click', async () => {
    const b = document.getElementById('copy-term');
    try {
      await navigator.clipboard.writeText(getCmds()[curTerm].code);
    } catch {
      /* ignore */
    }
    b.classList.add('is-copied');
    document.getElementById('copy-label').textContent = 'Copied';
    toast('Commands copied');
    window.setTimeout(() => {
      b.classList.remove('is-copied');
      document.getElementById('copy-label').textContent = 'Copy';
    }, 1600);
  });

  // Inline SHA-256 checksums drawer
  const csToggle = document.getElementById('toggle-checksums');
  const csDrawer = document.getElementById('checksum-drawer');
  csToggle?.addEventListener('click', () => {
    const open = csDrawer.hidden;
    csDrawer.hidden = !open;
    csToggle.setAttribute('aria-expanded', String(open));
  });
  const betaCsToggle = document.getElementById('toggle-beta-checksums');
  const betaCsDrawer = document.getElementById('beta-checksum-drawer');
  betaCsToggle?.addEventListener('click', () => {
    const open = betaCsDrawer.hidden;
    betaCsDrawer.hidden = !open;
    betaCsToggle.setAttribute('aria-expanded', String(open));
  });
  document.querySelectorAll('[data-copy-hash]').forEach((b) =>
    b.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(b.dataset.copyHash);
      } catch {
        /* ignore */
      }
      b.textContent = 'Copied';
      toast('SHA-256 hash copied');
      window.setTimeout(() => {
        b.textContent = 'Copy';
      }, 1300);
    }),
  );

  document.querySelectorAll('[data-copy-cmd]').forEach((b) =>
    b.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(b.dataset.copyCmd);
      } catch {
        /* ignore */
      }
      b.textContent = 'Copied';
      toast('Command copied');
      window.setTimeout(() => {
        b.textContent = 'Copy';
      }, 1300);
    }),
  );

  // FAQ chat with typing dots
  const FAQS = {
    size: [
      'What is the maximum file or folder size?',
      'Resumable parallel chunking streams files and nested folders up to 10 GB+ without buffering them in browser memory.',
    ],
    security: [
      'Is it safe on shared office Wi-Fi?',
      'Yes. Turn on Office Room Protection for a 4-digit PIN, HMAC httpOnly sessions, Host Approval, and optional AES-256-GCM encryption.',
    ],
    clipboard: [
      'Can I sync images via clipboard?',
      'Yes. UTF-8 text snippets and screenshots (PNG, JPEG, WebP, GIF) sync over WebSockets. Try pasting a screenshot in the Clipboard tab above!',
    ],
    compare: [
      'How is it different from LocalSend or PairDrop?',
      'No phone app install like LocalSend, fully offline self-contained on your machine, plus folder beaming, image clipboard, peer chat, Room PIN, share links, and a CLI.',
    ],
  };
  const chatMsgs = document.getElementById('chat-messages');
  const initFaqNodes = chatMsgs ? chatMsgs.cloneNode(true).childNodes : [];
  function pushFaq(cls, txt) {
    const d = document.createElement('div');
    d.className = `bubble ${cls}`;
    d.textContent = txt;
    chatMsgs.appendChild(d);
    chatMsgs.scrollTop = chatMsgs.scrollHeight;
  }
  function replyFaqWithTyping(text) {
    const t = makeTypingBubble('bubble in');
    chatMsgs.appendChild(t);
    chatMsgs.scrollTop = chatMsgs.scrollHeight;
    window.setTimeout(() => {
      t.remove();
      pushFaq('in', text);
    }, 360);
  }
  document.querySelectorAll('.q-pill[data-q]').forEach((b) =>
    b.addEventListener('click', () => {
      const f = FAQS[b.dataset.q];
      if (!f) return;
      pushFaq('out', f[0]);
      replyFaqWithTyping(f[1]);
    }),
  );
  document.getElementById('chat-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const inp = document.getElementById('chat-input');
    const q = inp.value.trim();
    if (!q) return;
    inp.value = '';
    pushFaq('out', q);
    const l = q.toLowerCase();
    const k = /size|gb|big|folder/.test(l)
      ? 'size'
      : /pin|safe|secur|office|aes/.test(l)
        ? 'security'
        : /clip|img|image|screen/.test(l)
          ? 'clipboard'
          : 'compare';
    replyFaqWithTyping(FAQS[k][1]);
  });
  document.getElementById('chat-reset')?.addEventListener('click', () => {
    chatMsgs.textContent = '';
    initFaqNodes.forEach((n) => chatMsgs.appendChild(n.cloneNode(true)));
  });

  // Nav spy & scroll line
  const navBox = document.getElementById('island-nav');
  const navPill = document.getElementById('nav-pill');
  const navLinks = Array.from(document.querySelectorAll('.nav-link'));
  const dockLinks = Array.from(document.querySelectorAll('.dock-link'));
  let curNav = navLinks[0] || null;
  let curHit = 'demo';
  let navLockHit = null;
  let navLockUntil = 0;
  function setActiveSection(hit) {
    curHit = hit;
    const m = navLinks.find((a) => a.getAttribute('href') === `#${hit}`);
    if (m && m !== curNav) {
      curNav = m;
      navLinks.forEach((a) => {
        const isAct = a === m;
        a.classList.toggle('is-active', isAct);
        if (isAct) a.setAttribute('aria-current', 'location');
        else a.removeAttribute('aria-current');
      });
      slide(navBox, navPill, m);
    }
    dockLinks.forEach((a) => {
      const isAct = a.getAttribute('href') === `#${hit}`;
      a.classList.toggle('is-active', isAct);
      if (isAct) a.setAttribute('aria-current', 'location');
      else a.removeAttribute('aria-current');
    });
  }
  function selectSectionFromLink(id) {
    navLockHit = id;
    navLockUntil = Date.now() + 900;
    setActiveSection(id);
  }
  navLinks.forEach((a) => {
    a.addEventListener('mouseenter', () => slide(navBox, navPill, a));
    a.addEventListener('click', () => {
      const id = (a.getAttribute('href') || '').replace(/^#/, '');
      if (id) selectSectionFromLink(id);
    });
  });
  navBox?.addEventListener('mouseleave', () => {
    if (curNav) slide(navBox, navPill, curNav);
  });
  dockLinks.forEach((a) =>
    a.addEventListener('click', () => {
      const id = (a.getAttribute('href') || '').replace(/^#/, '');
      if (id) selectSectionFromLink(id);
    }),
  );
  const scrollLine = document.getElementById('scroll-line');
  const islandHdr = document.getElementById('island-header');
  const secIds = ['demo', 'features', 'downloads', 'quickstart', 'faq']
    .map((id) => document.getElementById(id))
    .filter(Boolean);
  window.addEventListener(
    'scroll',
    () => {
      const y = window.scrollY || 0;
      const max = Math.max(
        1,
        document.documentElement.scrollHeight - window.innerHeight,
      );
      if (scrollLine)
        scrollLine.style.transform = `scaleX(${Math.min(1, y / max)})`;
      if (islandHdr) islandHdr.classList.toggle('is-scrolled', y > 40);
      let hit = 'demo';
      for (const sec of secIds) if (sec.offsetTop <= y + 260) hit = sec.id;
      if (navLockHit) {
        if (hit === navLockHit || Date.now() >= navLockUntil) {
          navLockHit = null;
        } else {
          return;
        }
      }
      if (hit !== curHit) setActiveSection(hit);
    },
    { passive: true },
  );

  // Tactile click ripples and magnetic primary CTAs (clean neutral hover on cards)
  if (!reduced) {
    document
      .querySelectorAll('.app-btn, .d-btn, .island-cta, .island-star')
      .forEach((btn) => {
        btn.classList.add('has-ripple');
        btn.addEventListener('pointerdown', (e) => {
          if (e.button !== 0) return;
          const r = btn.getBoundingClientRect();
          const dot = document.createElement('span');
          dot.className = 'ab-ripple';
          dot.style.left = `${e.clientX - r.left}px`;
          dot.style.top = `${e.clientY - r.top}px`;
          btn.appendChild(dot);
          window.setTimeout(() => dot.remove(), 560);
        });
      });
    document
      .querySelectorAll('#hero-dl-btn, #cta-dl-btn, .island-cta')
      .forEach((btn) => {
        btn.classList.add('btn-magnetic');
        btn.addEventListener('pointermove', (e) => {
          if (e.pointerType === 'touch') return;
          const r = btn.getBoundingClientRect();
          const dx = ((e.clientX - (r.left + r.width / 2)) / r.width) * 7;
          const dy = ((e.clientY - (r.top + r.height / 2)) / r.height) * 5;
          btn.style.transform = `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0)`;
        });
        btn.addEventListener('pointerleave', () => {
          btn.style.transform = '';
        });
      });
  }

  // Escape closes drawer (native <dialog> handles Escape for open modals)
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (pairModal?.open || previewModal?.open) return;
    if (shell?.classList.contains('is-expanded')) {
      setDrawerOpen(false, { restoreFocus: true });
    }
  });

  // Live GitHub star count (gracefully hidden if offline or rate-limited)
  fetch('https://api.github.com/repos/ursishant/airbridge')
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      const n = data?.stargazers_count;
      const el = document.getElementById('gh-star-count');
      if (el && typeof n === 'number') {
        const fmt = n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
        el.textContent = fmt;
        el.hidden = false;
        const ctaStar = document.getElementById('cta-star-label');
        if (ctaStar) ctaStar.textContent = `Star ${fmt} on GitHub`;
        if (curNav) slide(navBox, navPill, curNav);
      }
    })
    .catch(() => {
      /* keep clean Star label without count */
    });

  // Accurate OS detection (mobile handoff first, then desktop platform auto-highlight)
  const DL = {
    'macos-arm64': [
      'Download for macOS',
      'For your Mac',
      'https://github.com/ursishant/airbridge/releases/download/v1.2.0/AirBridge-v1.2.0-macos-arm64.tar.xz',
    ],
    'macos-x64': [
      'Download for macOS Intel',
      'For your Mac',
      'https://github.com/ursishant/airbridge/releases/download/v1.2.0/AirBridge-v1.2.0-macos-x64.tar.xz',
    ],
    'windows-x64': [
      'Download for Windows',
      'For your PC',
      'https://github.com/ursishant/airbridge/releases/download/v1.2.0/AirBridge-v1.2.0-windows-x64.zip',
    ],
    'linux-x64': [
      'Download for Linux',
      'For Linux',
      'https://github.com/ursishant/airbridge/releases/download/v1.2.0/AirBridge-v1.2.0-linux-x64.tar.xz',
    ],
    'linux-arm64': [
      'Download for Linux ARM64',
      'For Linux',
      'https://github.com/ursishant/airbridge/releases/download/v1.2.0/AirBridge-v1.2.0-linux-arm64.tar.xz',
    ],
  };
  function getCanonicalShareUrl() {
    const canonical = document.querySelector('link[rel="canonical"]')?.href;
    if (canonical) return canonical;
    try {
      const u = new URL(window.location.href);
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        u.hash = '';
        return u.toString();
      }
    } catch {
      /* fall back to canonical GitHub Pages URL */
    }
    return 'https://ursishant.github.io/airbridge/';
  }

  const mobileHandoffCard = document.getElementById('mobile-handoff-card');
  const mobileShareBtn = document.getElementById('mobile-share-btn');
  const mobileCopyBtn = document.getElementById('mobile-copy-btn');
  const mobileCopyLabel = document.getElementById('mobile-copy-label');
  const mobileFallbackWrap = document.getElementById('mobile-handoff-fallback');
  const mobileFallbackInput = document.getElementById('mobile-handoff-url');
  const defaultMobileCopyLabel = mobileCopyLabel?.textContent || 'Copy Link';
  let mobileCopyTimer = null;

  function revealMobileFallbackUrl(url) {
    if (!mobileFallbackWrap || !mobileFallbackInput) return;
    mobileFallbackInput.value = url;
    mobileFallbackWrap.hidden = false;
    mobileFallbackInput.focus();
    mobileFallbackInput.select();
    try {
      mobileFallbackInput.setSelectionRange(0, url.length);
    } catch {
      /* ignore */
    }
  }

  async function copyMobileShareUrl() {
    const url = getCanonicalShareUrl();
    try {
      if (!navigator.clipboard?.writeText)
        throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(url);
      toast('Link copied — open it on your desktop');
      return true;
    } catch {
      revealMobileFallbackUrl(url);
      toast('Select and copy the link below for desktop');
      return false;
    }
  }

  mobileShareBtn?.addEventListener('click', async () => {
    const url = getCanonicalShareUrl();
    if (typeof navigator.share === 'function') {
      try {
        await navigator.share({
          title: 'AirBridge — Local Wi-Fi File Transfer',
          text: 'Install AirBridge on your computer to transfer files with your phone over local Wi-Fi.',
          url,
        });
        toast('Shared AirBridge desktop link');
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return;
        // Web Share failed for a technical reason: fall back to clipboard copy
      }
    }
    await copyMobileShareUrl();
  });

  mobileCopyBtn?.addEventListener('click', async () => {
    const ok = await copyMobileShareUrl();
    if (ok && mobileCopyLabel) {
      mobileCopyLabel.textContent = 'Copied';
      if (mobileCopyTimer) window.clearTimeout(mobileCopyTimer);
      mobileCopyTimer = window.setTimeout(() => {
        mobileCopyLabel.textContent = defaultMobileCopyLabel;
        mobileCopyTimer = null;
      }, 1400);
    }
  });

  mobileFallbackInput?.addEventListener('click', () => {
    mobileFallbackInput.select();
    try {
      mobileFallbackInput.setSelectionRange(
        0,
        mobileFallbackInput.value.length,
      );
    } catch {
      /* ignore */
    }
  });

  async function detectVisitorOs() {
    const ua = navigator.userAgent || '';
    const isMobileUaData = navigator.userAgentData?.mobile === true;
    const isMobileUa = /iPhone|iPad|iPod|Android/i.test(ua);
    const isTouchIpadOs =
      /Macintosh/i.test(ua) && (navigator.maxTouchPoints || 0) > 1;
    if (isMobileUaData || isMobileUa || isTouchIpadOs) return 'mobile';
    if (/Windows/i.test(ua)) return 'windows-x64';
    if (/Linux/i.test(ua) && !/Android/i.test(ua)) {
      if (/aarch64|arm64/i.test(ua)) return 'linux-arm64';
      return 'linux-x64';
    }
    if (/Mac/i.test(ua)) {
      if (navigator.userAgentData?.getHighEntropyValues) {
        try {
          const info = await navigator.userAgentData.getHighEntropyValues([
            'architecture',
          ]);
          if (info.architecture === 'x86') return 'macos-x64';
        } catch {
          /* default to arm64 on Mac */
        }
      }
      return 'macos-arm64';
    }
    return null;
  }
  const islandCta =
    document.getElementById('island-cta') ||
    document.querySelector('.island-cta');
  const islandCtaLabel = document.getElementById('island-cta-label');
  islandCta?.addEventListener('click', (e) => {
    if (html.getAttribute('data-device-mode') !== 'mobile') return;
    if (!mobileHandoffCard || mobileHandoffCard.hidden) return;
    e.preventDefault();
    if (shell?.classList.contains('is-expanded')) setDrawerOpen(false);
    mobileHandoffCard.scrollIntoView({
      behavior: reduced ? 'auto' : 'smooth',
      block: 'center',
    });
  });

  detectVisitorOs().then((osKey) => {
    const heroBtn = document.getElementById('hero-dl-btn');
    const heroLbl = document.getElementById('hero-dl-label');
    const heroAllPlatformsBtn = document.getElementById(
      'hero-all-platforms-btn',
    );
    const ctaBtn = document.getElementById('cta-dl-btn');
    const ctaLbl = document.getElementById('cta-dl-label');
    if (osKey === 'mobile') {
      html.setAttribute('data-device-mode', 'mobile');
      if (mobileHandoffCard) mobileHandoffCard.hidden = false;
      if (mobileFallbackInput)
        mobileFallbackInput.value = getCanonicalShareUrl();
      if (heroBtn) {
        heroBtn.setAttribute('href', '#downloads');
        heroBtn.hidden = true;
      }
      if (heroAllPlatformsBtn) heroAllPlatformsBtn.hidden = true;
      if (islandCta) islandCta.setAttribute('href', '#mobile-handoff-card');
      if (islandCtaLabel) islandCtaLabel.textContent = 'Send to Desktop';
      if (ctaBtn) ctaBtn.setAttribute('href', '#downloads');
      if (ctaLbl) ctaLbl.textContent = 'View Desktop Releases';
      const mobileCallout = document.getElementById('dl-mobile-callout');
      if (mobileCallout) mobileCallout.hidden = false;
      document.querySelectorAll('[data-rec]').forEach((el) => {
        el.hidden = true;
      });
      return;
    }
    html.removeAttribute('data-device-mode');
    if (!osKey || !DL[osKey]) return;
    if (heroLbl) heroLbl.textContent = DL[osKey][0];
    if (heroBtn) heroBtn.href = DL[osKey][2];
    if (ctaLbl) ctaLbl.textContent = DL[osKey][0];
    if (ctaBtn) ctaBtn.href = DL[osKey][2];
    const rec = document.querySelector(`[data-rec="${osKey}"]`);
    if (rec) {
      rec.textContent = DL[osKey][1];
      rec.hidden = false;
    }
    const dlBtn = document.querySelector(`[data-dl-btn="${osKey}"]`);
    if (dlBtn) {
      dlBtn.classList.remove('btn-glass');
      dlBtn.classList.add('btn-accent');
    }
  });

  // Reveal observer
  const reveals = Array.from(document.querySelectorAll('.reveal'));
  if ('IntersectionObserver' in window && !reduced) {
    const io = new IntersectionObserver(
      (es) =>
        es.forEach((en) => {
          if (en.isIntersecting) {
            en.target.classList.add('is-visible');
            io.unobserve(en.target);
          }
        }),
      { threshold: 0.1 },
    );
    reveals.forEach((el) => io.observe(el));
  } else reveals.forEach((el) => el.classList.add('is-visible'));

  // Boot (restore saved appearance + sandbox state without toast spam)
  applyTheme(prefs.theme, false);
  applyAccent(prefs.accent, false);
  applySurface(prefs.surface, false);
  applyRadius(prefs.radius, false);
  syncControlsFromState();
  renderPeers();
  renderVault();
  renderClips();
  renderChat();
  setDemoTab(state.activeDemoTab, false);
  setTerm(state.activeTermTab, false);
  updatePairUrl();
  function syncSliders() {
    const aD = demoTabs.find((t) => t.classList.contains('is-active'));
    const aT = termTabs.find((t) => t.classList.contains('is-active'));
    if (aD) syncDemoSlider(aD);
    if (aT) slide(termBox, termSlider, aT);
    if (curNav) slide(navBox, navPill, curNav);
    updateDemoTabFades();
    syncAllPillGroups();
  }
  window.requestAnimationFrame(syncSliders);
  window.addEventListener('resize', syncSliders);
  window.addEventListener('load', syncSliders);
  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => syncSliders());
    [demoBox, termBox, navBox, ...pillGroups.map((g) => g.box)].forEach(
      (el) => {
        if (el) ro.observe(el);
      },
    );
  }
})();
