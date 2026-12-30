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
  function clearToast() {
    if (toastTimer) {
      window.clearTimeout(toastTimer);
      toastTimer = null;
    }
    undoAction = null;
    if (toastUndo) toastUndo.hidden = true;
    if (toastEl) toastEl.classList.remove('is-visible');
    hideToastPopover();
    if (toastLiveRegion) toastLiveRegion.textContent = '';
  }
  toastUndo?.addEventListener('click', () => {
    const action = undoAction;
    clearToast();
    if (action) action();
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
    let h = Math.imul(seed | 0, 2654435761) >>> 0;
    for (let gy = 0; gy < 7; gy++) {
      for (let gx = 0; gx < 7; gx++) {
        if ((gx < 3 && gy < 3) || (gx > 3 && gy < 3) || (gx < 3 && gy > 3))
          continue;
        h = (Math.imul(h, 1664525) + 1013904223) >>> 0;
        if (((h >>> 16) & 3) !== 0) mk(6 + gx * 8, 6 + gy * 8, 5.5, 5.5, false);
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

  // Unified clipboard feedback controller with inline manual fallback
  const copyButtonTimers = new WeakMap();
  let copyFallbackSeq = 0;

  function selectFieldContents(field) {
    if (!field) return;
    field.focus();
    field.select();
    try {
      field.setSelectionRange(0, field.value.length);
    } catch {
      /* ignore */
    }
  }

  function hideInlineCopyFallback(host) {
    if (!host) return;
    const existing = host.querySelector(':scope > [data-copy-fallback]');
    if (existing) existing.hidden = true;
  }

  function clearAllCopyFallbacks() {
    document.querySelectorAll('[data-copy-fallback]').forEach((el) => {
      el.hidden = true;
    });
  }

  function showInlineCopyFallback(
    host,
    text,
    { insertBefore = null, trigger = null } = {},
  ) {
    if (!host) return null;
    let box = host.querySelector(':scope > [data-copy-fallback]');
    const multiline = text.includes('\n');
    const desiredTag = multiline ? 'TEXTAREA' : 'INPUT';
    if (!box) {
      copyFallbackSeq += 1;
      const inputId = `copy-fallback-input-${copyFallbackSeq}`;
      box = document.createElement('div');
      box.className = 'copy-fallback';
      box.setAttribute('data-copy-fallback', '');
      box.setAttribute('role', 'region');
      box.setAttribute('aria-label', 'Manual copy fallback');

      const head = document.createElement('div');
      head.className = 'copy-fallback-head';
      const lbl = document.createElement('label');
      lbl.className = 'copy-fallback-lbl';
      lbl.setAttribute('for', inputId);
      lbl.textContent = 'Clipboard blocked: select and copy manually:';
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'copy-fallback-close';
      closeBtn.textContent = 'Dismiss';
      closeBtn.addEventListener('click', () => {
        const returnTarget = box._copyTrigger;
        box.hidden = true;
        if (
          returnTarget &&
          returnTarget.isConnected &&
          typeof returnTarget.focus === 'function'
        ) {
          returnTarget.focus();
        }
      });
      head.append(lbl, closeBtn);
      box.appendChild(head);

      const field = document.createElement(multiline ? 'textarea' : 'input');
      field.id = inputId;
      field.className = 'copy-fallback-input';
      field.readOnly = true;
      if (multiline) {
        field.rows = Math.min(6, Math.max(2, text.split('\n').length));
      } else {
        field.type = 'text';
      }
      field.addEventListener('click', () => selectFieldContents(field));
      box.appendChild(field);

      if (insertBefore && insertBefore.parentNode === host) {
        host.insertBefore(box, insertBefore);
      } else {
        host.appendChild(box);
      }
    } else {
      const existingField = box.querySelector('.copy-fallback-input');
      if (existingField && existingField.tagName !== desiredTag) {
        const inputId = existingField.id;
        const field = document.createElement(multiline ? 'textarea' : 'input');
        field.id = inputId;
        field.className = 'copy-fallback-input';
        field.readOnly = true;
        if (multiline) {
          field.rows = Math.min(6, Math.max(2, text.split('\n').length));
        } else {
          field.type = 'text';
        }
        field.addEventListener('click', () => selectFieldContents(field));
        existingField.replaceWith(field);
      }
    }
    const field = box.querySelector('.copy-fallback-input');
    if (field) {
      field.value = text;
      if (multiline && field.tagName === 'TEXTAREA') {
        field.rows = Math.min(6, Math.max(2, text.split('\n').length));
      }
    }
    box._copyTrigger = trigger || null;
    box.hidden = false;
    selectFieldContents(field);
    return box;
  }

  async function copyWithFeedback({
    text,
    trigger,
    labelEl = trigger,
    idleLabel,
    copiedLabel = 'Copied',
    errorLabel = 'Manual copy',
    successToast = 'Copied to clipboard',
    errorToast = 'Clipboard blocked: select and copy below',
    statusEl = null,
    statusSuccessText = '',
    statusErrorText = '',
    fallbackHost = null,
    fallbackInsertBefore = null,
    copiedClass = '',
    durationMs = 1400,
  }) {
    const resolvedIdle = idleLabel ?? labelEl?.textContent ?? 'Copy';
    const prevTimer = trigger ? copyButtonTimers.get(trigger) : null;
    if (prevTimer) window.clearTimeout(prevTimer);

    let copied = false;
    try {
      if (
        !navigator.clipboard ||
        typeof navigator.clipboard.writeText !== 'function'
      ) {
        throw new Error('Clipboard API unavailable');
      }
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch {
      copied = false;
    }

    if (copied) {
      trigger?.classList.remove('is-copy-error');
      if (copiedClass) trigger?.classList.add(copiedClass);
      if (trigger) trigger.dataset.copyState = 'copied';
      if (labelEl && copiedLabel !== null) labelEl.textContent = copiedLabel;
      if (statusEl) statusEl.textContent = statusSuccessText || successToast;
      hideInlineCopyFallback(fallbackHost);
      toast(successToast);
    } else {
      if (copiedClass) trigger?.classList.remove(copiedClass);
      trigger?.classList.add('is-copy-error');
      if (trigger) trigger.dataset.copyState = 'error';
      if (labelEl && errorLabel !== null) labelEl.textContent = errorLabel;
      if (statusEl) statusEl.textContent = statusErrorText || errorToast;
      showInlineCopyFallback(fallbackHost, text, {
        insertBefore: fallbackInsertBefore,
        trigger,
      });
      toast(errorToast);
    }

    if (trigger) {
      const timer = window.setTimeout(() => {
        if (copiedClass) trigger.classList.remove(copiedClass);
        trigger.classList.remove('is-copy-error');
        delete trigger.dataset.copyState;
        if (labelEl && idleLabel !== null) labelEl.textContent = resolvedIdle;
        if (statusEl) statusEl.textContent = '';
        copyButtonTimers.delete(trigger);
      }, durationMs);
      copyButtonTimers.set(trigger, timer);
    }
    return copied;
  }

  // Reactive pub/sub store for the interactive AirBridge landing demo
  const VFILTERS = ['all', 'file', 'folder', 'locked'];
  const DEMO_TABS = ['transfer', 'clipboard', 'chat', 'tools'];
  const TERM_TABS = ['standalone', 'source', 'docker', 'cli'];
  const DL_FILTERS = ['all', 'macos', 'windows', 'linux'];
  const PAIR_PROTOS = ['http', 'https'];
  const PAIR_HOSTS = ['ip', 'local'];
  const DEFAULT_LOCAL_HOST = 'airbridge-host.local';
  const DEFAULT_HTTPS_PORT = '5443';
  const DEFAULT_QS_IP =
    document.getElementById('qs-ip')?.defaultValue?.trim() ||
    window.location.hostname ||
    'localhost';
  const DEFAULT_QS_PORT =
    document.getElementById('qs-port')?.defaultValue?.trim() || '5050';
  const INITIAL_BENTO_CHAT = [
    { cls: 'in', text: 'iPhone 16: Waiting on the export...' },
  ];

  function deriveJoinUrl(s) {
    const proto = PAIR_PROTOS.includes(s.pairProto) ? s.pairProto : 'http';
    const ip = (s.qsIp || '').trim() || DEFAULT_QS_IP;
    const port =
      proto === 'https'
        ? DEFAULT_HTTPS_PORT
        : (s.qsPort || '').trim() || DEFAULT_QS_PORT;
    const host = s.pairHost === 'local' ? DEFAULT_LOCAL_HOST : ip;
    return `${proto}://${host}:${port}`;
  }

  function derivePinState(s) {
    const required = Boolean(s.toggles?.pin);
    return {
      required,
      pin: s.pin,
      status: required ? s.bentoPinStatus : 'disabled',
    };
  }

  function initialState() {
    const defaultUrl = `http://${DEFAULT_QS_IP}:${DEFAULT_QS_PORT}`;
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
      bentoPinStatus: 'locked',
      activeChannel: 'all',
      activeDemoTab: 'transfer',
      activeTermTab: 'standalone',
      dlFilter: 'all',
      qsIp: DEFAULT_QS_IP,
      qsPort: DEFAULT_QS_PORT,
      pairProto: 'http',
      pairHost: 'ip',
      qrSeed: 11,
      ringing: false,
      transferQueue: [],
      activeTransfer: null,
      bentoChatFeed: INITIAL_BENTO_CHAT.map((m) => ({ ...m })),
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
          text: defaultUrl,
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
            text: `Connected directly on ${DEFAULT_QS_IP}.`,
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

  let hasSavedDlFilter = false;
  let hasManualDlFilter = false;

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
    if (DL_FILTERS.includes(s.dlFilter)) {
      base.dlFilter = s.dlFilter;
      hasSavedDlFilter = true;
    }
    if (typeof s.qsIp === 'string' && s.qsIp.trim())
      base.qsIp = s.qsIp.trim().slice(0, 48);
    if (typeof s.qsPort === 'string' && s.qsPort.trim())
      base.qsPort = s.qsPort.trim().slice(0, 8);
    if (PAIR_PROTOS.includes(s.pairProto)) base.pairProto = s.pairProto;
    if (PAIR_HOSTS.includes(s.pairHost)) base.pairHost = s.pairHost;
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

  function persistState(s) {
    if (!s) return;
    writeJson(STATE_KEY, {
      encryptNext: s.encryptNext,
      vaultFilter: s.vaultFilter,
      vaultGrid: s.vaultGrid,
      roomName: s.roomName,
      limit: s.limit,
      pendingDecision: s.pendingDecision,
      toggles: s.toggles,
      pin: s.pin,
      activeChannel: s.activeChannel,
      activeDemoTab: s.activeDemoTab,
      activeTermTab: s.activeTermTab,
      dlFilter: s.dlFilter,
      qsIp: s.qsIp,
      qsPort: s.qsPort,
      pairProto: s.pairProto,
      pairHost: s.pairHost,
      peers: s.peers,
      vault: s.vault.filter((v) => !v.blobUrl && !v.imgUrl),
      clips: s.clips.filter((c) => !c.imgUrl),
      unread: s.unread,
      messages: s.messages,
    });
  }

  function createDemoStore(initial) {
    let current = initial;
    const listeners = new Set();

    function notify(action) {
      listeners.forEach((listener) => listener(current, action));
    }

    function dispatch(action) {
      if (!action || typeof action.type !== 'string') return current;
      let shouldPersist = false;

      switch (action.type) {
        case 'SET_QS_IP': {
          const nextIp = String(action.ip || '')
            .trim()
            .slice(0, 48);
          current.qsIp = nextIp || DEFAULT_QS_IP;
          shouldPersist = true;
          break;
        }
        case 'SET_QS_PORT': {
          const nextPort = String(action.port || '')
            .trim()
            .slice(0, 8);
          current.qsPort = nextPort || DEFAULT_QS_PORT;
          shouldPersist = true;
          break;
        }
        case 'SET_PAIR_PROTO': {
          if (PAIR_PROTOS.includes(action.proto)) {
            current.pairProto = action.proto;
            shouldPersist = true;
          }
          break;
        }
        case 'SET_PAIR_HOST': {
          if (PAIR_HOSTS.includes(action.host)) {
            current.pairHost = action.host;
            shouldPersist = true;
          }
          break;
        }
        case 'ROTATE_QR': {
          current.qrSeed += 5;
          break;
        }
        case 'SET_PIN': {
          const pin = String(action.pin || '');
          if (/^\d{4}$/.test(pin)) {
            current.pin = pin;
            current.bentoPinStatus = 'locked';
            shouldPersist = true;
          }
          break;
        }
        case 'VERIFY_PIN': {
          if (!current.toggles.pin) {
            current.bentoPinStatus = 'disabled';
          } else {
            const attempt = String(action.attempt || '').trim();
            current.bentoPinStatus =
              attempt === current.pin ? 'unlocked' : 'error';
          }
          break;
        }
        case 'TOGGLE_SETTING': {
          const key = action.key;
          if (
            key &&
            Object.prototype.hasOwnProperty.call(current.toggles, key)
          ) {
            const next = !current.toggles[key];
            current.toggles[key] = next;
            if (key === 'e2ee') current.encryptNext = next;
            if (key === 'pin') {
              current.bentoPinStatus = next ? 'locked' : 'disabled';
            }
            shouldPersist = true;
          }
          break;
        }
        case 'TOGGLE_E2EE': {
          const next = !current.encryptNext;
          current.encryptNext = next;
          current.toggles.e2ee = next;
          shouldPersist = true;
          break;
        }
        case 'ENQUEUE_TRANSFERS': {
          const items = Array.isArray(action.items) ? action.items : [];
          if (!items.length) return current;
          items.forEach((item) => {
            current.transferQueue.push({
              id: item.id,
              name: item.name,
              size: item.size,
              ext: item.ext,
              kind: item.kind,
              locked: Boolean(current.encryptNext || current.toggles.e2ee),
              extra: item.extra || {},
              progress: 0,
              completed: false,
            });
          });
          break;
        }
        case 'START_NEXT_TRANSFER': {
          if (current.activeTransfer || !current.transferQueue.length) {
            return current;
          }
          const nextItem = current.transferQueue.shift();
          nextItem.progress = 10;
          nextItem.completed = false;
          current.activeTransfer = nextItem;
          break;
        }
        case 'UPDATE_TRANSFER_PROGRESS': {
          if (!current.activeTransfer) return current;
          current.activeTransfer.progress = Math.min(
            100,
            Math.max(0, Number(action.progress) || 0),
          );
          break;
        }
        case 'COMPLETE_ACTIVE_TRANSFER': {
          if (!current.activeTransfer) return current;
          const done = current.activeTransfer;
          done.progress = 100;
          done.completed = true;
          const vaultItem = {
            id: done.id,
            name: done.name,
            size: done.size,
            ext: done.ext,
            kind: done.kind,
            locked: done.locked,
            ...done.extra,
          };
          current.vault.unshift(vaultItem);
          if (!done.extra?.blobUrl && !done.extra?.imgUrl) {
            shouldPersist = true;
          }
          break;
        }
        case 'FINISH_TRANSFER_DISPLAY': {
          current.activeTransfer = null;
          break;
        }
        case 'UPDATE_VAULT_ITEM_PREVIEW': {
          const target = current.vault.find((v) => v.id === action.id);
          if (target) target.preview = action.preview;
          const queued = current.transferQueue.find((q) => q.id === action.id);
          if (queued) queued.extra.preview = action.preview;
          if (current.activeTransfer?.id === action.id) {
            current.activeTransfer.extra.preview = action.preview;
          }
          return current;
        }
        case 'REMOVE_VAULT_ITEM': {
          const idx = current.vault.indexOf(action.item);
          if (idx === -1) return current;
          current.vault.splice(idx, 1);
          shouldPersist = true;
          break;
        }
        case 'RESTORE_VAULT_ITEM': {
          current.vault.splice(action.index, 0, action.item);
          shouldPersist = true;
          break;
        }
        case 'SET_VAULT_FILTER': {
          if (VFILTERS.includes(action.filter)) {
            current.vaultFilter = action.filter;
            shouldPersist = true;
          }
          break;
        }
        case 'SET_VAULT_QUERY': {
          current.vaultQuery = String(action.query || '');
          break;
        }
        case 'TOGGLE_VAULT_GRID': {
          current.vaultGrid = !current.vaultGrid;
          shouldPersist = true;
          break;
        }
        case 'ADD_CLIP': {
          current.clips.unshift(action.clip);
          if (!action.clip?.imgUrl) shouldPersist = true;
          break;
        }
        case 'DELETE_CLIP': {
          current.clips = current.clips.filter((c) => c.id !== action.id);
          shouldPersist = true;
          break;
        }
        case 'SET_CLIP_QUERY': {
          current.clipQuery = String(action.query || '');
          break;
        }
        case 'SELECT_CHANNEL': {
          current.activeChannel = action.channel;
          current.unread[action.channel] = 0;
          shouldPersist = true;
          break;
        }
        case 'PUSH_CHAT_MESSAGE': {
          const ch = action.channel;
          if (!current.messages[ch]) current.messages[ch] = [];
          current.messages[ch].push(action.message);
          if (action.markUnreadIfInactive && current.activeChannel !== ch) {
            current.unread[ch] = (current.unread[ch] || 0) + 1;
          }
          shouldPersist = true;
          break;
        }
        case 'SEND_QUICK_REPLY': {
          const text = String(action.text || '').trim();
          if (!text) return current;
          current.bentoChatFeed.push({ cls: 'out', text });
          if (!current.messages.all) current.messages.all = [];
          current.messages.all.push({ cls: 'out', from: '', text });
          shouldPersist = true;
          break;
        }
        case 'SET_RINGING': {
          current.ringing = Boolean(action.ringing);
          break;
        }
        case 'SET_ROOM_NAME': {
          current.roomName =
            String(action.name || '').trim() || 'AirBridge Room';
          shouldPersist = true;
          break;
        }
        case 'ADJUST_LIMIT': {
          current.limit = Math.max(
            2,
            Math.min(50, current.limit + (Number(action.delta) || 0)),
          );
          shouldPersist = true;
          break;
        }
        case 'APPROVE_PENDING_PEER': {
          if (!current.peers.find((p) => p.id === 'ipad')) {
            current.peers.push({
              id: 'ipad',
              name: 'iPad Air',
              os: 'iPadOS',
              bat: '91%',
              kind: 'phone',
            });
            current.messages.ipad = [
              {
                cls: 'in',
                from: 'iPad Air',
                text: 'Thanks for approving! Joined the room.',
              },
            ];
          }
          current.pendingDecision = 'approved';
          shouldPersist = true;
          break;
        }
        case 'DENY_PENDING_PEER': {
          current.pendingDecision = 'denied';
          shouldPersist = true;
          break;
        }
        case 'SET_DEMO_TAB': {
          const next = DEMO_TABS.includes(action.tab) ? action.tab : 'transfer';
          current.activeDemoTab = next;
          if (next === 'chat') {
            current.unread[current.activeChannel] = 0;
          }
          if (action.persist !== false) shouldPersist = true;
          break;
        }
        case 'SET_TERM_TAB': {
          const next = TERM_TABS.includes(action.tab)
            ? action.tab
            : 'standalone';
          current.activeTermTab = next;
          if (action.persist !== false) shouldPersist = true;
          break;
        }
        case 'SET_DL_FILTER': {
          const next = DL_FILTERS.includes(action.filter)
            ? action.filter
            : 'all';
          current.dlFilter = next;
          if (action.persist !== false) shouldPersist = true;
          break;
        }
        case 'RESET_DEMO': {
          current.objectUrls.forEach((u) => URL.revokeObjectURL(u));
          try {
            window.localStorage.removeItem(STATE_KEY);
          } catch {
            /* ignore */
          }
          current = initialState();
          break;
        }
        default:
          return current;
      }

      if (shouldPersist) persistState(current);
      notify(action);
      return current;
    }

    return {
      getState: () => current,
      getJoinUrl: () => deriveJoinUrl(current),
      getPinState: () => derivePinState(current),
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      dispatch,
    };
  }

  const store = createDemoStore(loadState());

  function fmtSize(b) {
    if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
    if (b >= 1024) return `${Math.max(1, Math.round(b / 1024))} KB`;
    return `${b} B`;
  }

  // Renderers (safe DOM APIs only, driven by store subscriptions)
  const demoPeersEl = document.getElementById('demo-peers');
  function renderPeers(s = store.getState()) {
    const cnt = s.peers.length;
    document.getElementById('demo-peer-count').textContent = String(cnt);
    document.getElementById('nearby-count').textContent = String(cnt);
    if (!demoPeersEl) return;
    demoPeersEl.textContent = '';
    s.peers.forEach((peer) => {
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
    renderChannels(s);
  }

  const demoVaultEl = document.getElementById('demo-vault');
  function renderVault(s = store.getState()) {
    if (!demoVaultEl) return;
    demoVaultEl.classList.toggle('is-grid', s.vaultGrid);
    const q = s.vaultQuery.toLowerCase();
    const list = s.vault.filter((item) => {
      if (s.vaultFilter === 'file' && item.kind !== 'file') return false;
      if (s.vaultFilter === 'folder' && item.kind !== 'folder') return false;
      if (s.vaultFilter === 'locked' && !item.locked) return false;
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
        const idx = store.getState().vault.indexOf(item);
        if (idx === -1) return;
        store.dispatch({ type: 'REMOVE_VAULT_ITEM', item });
        toast(`Removed ${item.name}`, () => {
          store.dispatch({ type: 'RESTORE_VAULT_ITEM', index: idx, item });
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
    if (item.locked) {
      body.textContent =
        'Payload encrypted client-side with AES-256-GCM. Unlock with your passphrase to view contents in AirBridge.';
    } else if (item.imgUrl) {
      const im = document.createElement('img');
      im.src = item.imgUrl;
      im.alt = item.name;
      body.appendChild(im);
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

  // Reactive FIFO transfer queue runner
  const xferSlot = document.getElementById('demo-xfer-slot');
  const xferExtEl = document.getElementById('demo-xfer-ext');
  const xferNameEl = document.getElementById('demo-xfer-name');
  const xferSubEl = document.getElementById('demo-xfer-sub');
  const xferFill = document.getElementById('demo-xfer-fill');
  const xferPct = document.getElementById('demo-xfer-pct');
  let xferInterval = null;
  let xferAdvanceTimer = null;
  let xferIdSeq = 0;

  function stopTransferTimers() {
    if (xferInterval) {
      window.clearInterval(xferInterval);
      xferInterval = null;
    }
    if (xferAdvanceTimer) {
      window.clearTimeout(xferAdvanceTimer);
      xferAdvanceTimer = null;
    }
  }

  function renderTransferSlot(s = store.getState()) {
    if (!xferSlot || !xferFill) return;
    const active = s.activeTransfer;
    if (!active) {
      xferSlot.hidden = true;
      xferFill.style.width = '0%';
      xferFill.setAttribute('aria-valuenow', '0');
      if (xferPct) xferPct.textContent = '0%';
      return;
    }
    xferSlot.hidden = false;
    if (xferExtEl) {
      xferExtEl.textContent = active.locked
        ? 'LOCK'
        : active.kind === 'folder'
          ? 'DIR'
          : active.ext.slice(0, 4);
    }
    if (xferNameEl) xferNameEl.textContent = active.name;
    const queuedCount = s.transferQueue.length;
    if (xferSubEl) {
      const queueSuffix = queuedCount > 0 ? ` · ${queuedCount} queued` : '';
      xferSubEl.textContent = `${active.size} · 124 MB/s${active.locked ? ' · AES-256-GCM' : ' · Local Wi-Fi'}${queueSuffix}`;
    }
    xferFill.style.width = `${active.progress}%`;
    xferFill.setAttribute('aria-valuenow', String(active.progress));
    if (xferPct) {
      xferPct.textContent = active.completed ? 'Saved' : `${active.progress}%`;
    }
  }

  function pumpTransferQueue() {
    if (xferInterval || xferAdvanceTimer) return;
    const s = store.getState();
    if (s.activeTransfer || !s.transferQueue.length || !xferSlot || !xferFill) {
      return;
    }
    store.dispatch({ type: 'START_NEXT_TRANSFER' });
    xferInterval = window.setInterval(() => {
      const cur = store.getState().activeTransfer;
      if (!cur) {
        stopTransferTimers();
        return;
      }
      const nextProgress = Math.min(100, cur.progress + 15);
      if (nextProgress >= 100) {
        window.clearInterval(xferInterval);
        xferInterval = null;
        store.dispatch({ type: 'COMPLETE_ACTIVE_TRANSFER' });
        fireDemoConfetti();
        toast(`Saved ${cur.name}${cur.locked ? ' (encrypted)' : ''}`);
        const hasMore = store.getState().transferQueue.length > 0;
        xferAdvanceTimer = window.setTimeout(
          () => {
            xferAdvanceTimer = null;
            store.dispatch({ type: 'FINISH_TRANSFER_DISPLAY' });
            pumpTransferQueue();
          },
          hasMore ? 160 : 760,
        );
      } else {
        store.dispatch({
          type: 'UPDATE_TRANSFER_PROGRESS',
          progress: nextProgress,
        });
      }
    }, 85);
  }

  function enqueueTransfers(items) {
    if (!items.length) return;
    store.dispatch({ type: 'ENQUEUE_TRANSFERS', items });
    pumpTransferQueue();
  }

  function handleLocalFiles(files) {
    const list = Array.from(files || []);
    if (!list.length) return;
    const s = store.getState();
    const items = list.map((f) => {
      xferIdSeq += 1;
      const id = `v-${Date.now()}-${xferIdSeq}`;
      const ext = (f.name.split('.').pop() || 'FILE').toUpperCase();
      const dlUrl = URL.createObjectURL(f);
      s.objectUrls.push(dlUrl);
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
            store.dispatch({
              type: 'UPDATE_VAULT_ITEM_PREVIEW',
              id,
              preview: txt,
            });
          })
          .catch(() => {
            /* ignore preview read failure */
          });
      }
      return {
        id,
        name: f.name,
        size: fmtSize(f.size),
        ext,
        kind: 'file',
        extra,
      };
    });
    enqueueTransfers(items);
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
      xferIdSeq += 1;
      enqueueTransfers([
        {
          id: `v-${Date.now()}-${xferIdSeq}`,
          name: b.dataset.sample,
          size: b.dataset.size,
          ext: b.dataset.ext,
          kind: b.dataset.ext === 'FOLDER' ? 'folder' : 'file',
          extra: {},
        },
      ]);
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
  function syncEncryptUI(s = store.getState()) {
    const on = Boolean(s.encryptNext || s.toggles.e2ee);
    encChip?.classList.toggle('is-on', on);
    encChip?.setAttribute('aria-pressed', String(on));
    const sw = document.getElementById('tools-e2ee-switch');
    sw?.classList.toggle('is-on', on);
    sw?.setAttribute('aria-pressed', String(on));
  }
  encChip?.addEventListener('click', () => {
    store.dispatch({ type: 'TOGGLE_E2EE' });
    toast(`E2EE encryption ${store.getState().encryptNext ? 'ON' : 'OFF'}`);
  });

  document.querySelectorAll('[data-vfilter]').forEach((b) =>
    b.addEventListener('click', () => {
      store.dispatch({ type: 'SET_VAULT_FILTER', filter: b.dataset.vfilter });
      syncPillGroup(b.closest('.vault-filters'));
      animateRows('#demo-vault .demo-vrow');
    }),
  );
  document.getElementById('vault-search')?.addEventListener('input', (e) => {
    store.dispatch({ type: 'SET_VAULT_QUERY', query: e.target.value });
  });
  document
    .getElementById('vault-view-toggle')
    ?.addEventListener('click', () => {
      store.dispatch({ type: 'TOGGLE_VAULT_GRID' });
    });

  // Clipboard renderer & paste image support
  const clipListEl = document.getElementById('demo-clip-list');
  function renderClips(s = store.getState()) {
    if (!clipListEl) return;
    const q = s.clipQuery.toLowerCase();
    const list = s.clips.filter((c) => !q || c.text.toLowerCase().includes(q));
    document.getElementById('clip-count-lbl').textContent =
      `${s.clips.length} items synced`;
    clipListEl.textContent = '';
    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'vault-empty';
      empty.textContent = s.clips.length
        ? 'No matching clipboard snippets.'
        : 'No clipboard snippets synced yet.';
      clipListEl.appendChild(empty);
      return;
    }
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
      cp.addEventListener('click', () => {
        copyWithFeedback({
          text: c.text,
          trigger: cp,
          idleLabel: 'Copy',
          copiedLabel: 'Copied',
          errorLabel: 'Copy failed',
          successToast: 'Copied snippet',
          errorToast: 'Clipboard blocked: select and copy snippet below',
          fallbackHost: clipListEl,
          durationMs: 1200,
        });
      });
      const dl = document.createElement('button');
      dl.type = 'button';
      dl.className = 'demo-vact apple-press';
      dl.textContent = 'Delete';
      dl.addEventListener('click', () => {
        store.dispatch({ type: 'DELETE_CLIP', id: c.id });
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
    store.dispatch({
      type: 'ADD_CLIP',
      clip: {
        id: `c-${Date.now()}`,
        text: txt,
        meta: 'Synced · This device · Just now',
        imgUrl: null,
      },
    });
    toast('Synced to clipboard');
  });
  document.getElementById('demo-clip-input')?.addEventListener('paste', (e) => {
    const items = Array.from(e.clipboardData?.items || []);
    const imgItem = items.find((it) => it.type.startsWith('image/'));
    if (!imgItem) return;
    const blob = imgItem.getAsFile();
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    store.getState().objectUrls.push(url);
    store.dispatch({
      type: 'ADD_CLIP',
      clip: {
        id: `c-${Date.now()}`,
        text: 'Pasted screenshot.png',
        meta: `Image · ${fmtSize(blob.size)} · Just now`,
        imgUrl: url,
      },
    });
    toast('Image synced to clipboard');
  });
  document.getElementById('clip-search')?.addEventListener('input', (e) => {
    store.dispatch({ type: 'SET_CLIP_QUERY', query: e.target.value });
  });

  // Chat (Broadcast + 1:1 peers + unread badge)
  const channelsEl = document.getElementById('chat-channels');
  const chatBodyEl = document.getElementById('demo-chat-body');
  function renderChannels(s = store.getState()) {
    if (!channelsEl) return;
    const totalUnread = Object.values(s.unread).reduce((a, b) => a + b, 0);
    const ub = document.getElementById('chat-unread-badge');
    if (ub) {
      ub.textContent = String(totalUnread);
      ub.hidden = totalUnread === 0;
    }
    channelsEl.textContent = '';
    const chans = [
      { id: 'all', name: 'Room Broadcast' },
      ...s.peers.map((p) => ({ id: p.id, name: p.name })),
    ];
    chans.forEach((ch) => {
      const isActive = s.activeChannel === ch.id;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `ch-btn${isActive ? ' is-active' : ''}`;
      b.setAttribute('aria-pressed', String(isActive));
      const nm = document.createElement('span');
      nm.textContent = ch.name;
      b.appendChild(nm);
      const u = s.unread[ch.id] || 0;
      if (u > 0) {
        const bd = document.createElement('span');
        bd.className = 'mini-badge';
        bd.textContent = String(u);
        b.appendChild(bd);
      }
      b.addEventListener('click', () => {
        store.dispatch({ type: 'SELECT_CHANNEL', channel: ch.id });
      });
      channelsEl.appendChild(b);
    });
  }
  function renderChat(s = store.getState()) {
    if (!chatBodyEl) return;
    const chName =
      s.activeChannel === 'all'
        ? 'Room Broadcast'
        : s.peers.find((p) => p.id === s.activeChannel)?.name || 'Peer';
    document.getElementById('active-channel-title').textContent = chName;
    document.getElementById('active-channel-sub').textContent =
      s.activeChannel === 'all'
        ? `${s.peers.length} devices online`
        : 'Direct 1:1 channel';
    chatBodyEl.textContent = '';
    const msgs = s.messages[s.activeChannel] || [];
    msgs.forEach((m) => {
      const d = document.createElement('div');
      d.className = `d-msg ${m.cls}`;
      if (m.from) {
        const sEl = document.createElement('strong');
        sEl.textContent = m.from;
        d.appendChild(sEl);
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
  const pendingChatTimers = new Set();
  const pendingTypingBubbles = new Set();
  function clearPendingDemoChat() {
    pendingChatTimers.forEach((id) => window.clearTimeout(id));
    pendingChatTimers.clear();
    pendingTypingBubbles.forEach((el) => el.remove());
    pendingTypingBubbles.clear();
  }
  function sendDemoChat(txt) {
    const s = store.getState();
    const ch = s.activeChannel;
    store.dispatch({
      type: 'PUSH_CHAT_MESSAGE',
      channel: ch,
      message: { cls: 'out', from: '', text: txt },
    });
    const typing = makeTypingBubble('d-msg in');
    pendingTypingBubbles.add(typing);
    chatBodyEl?.appendChild(typing);
    if (chatBodyEl) chatBodyEl.scrollTop = chatBodyEl.scrollHeight;
    const replyFrom =
      ch === 'all'
        ? 'iPhone 16'
        : s.peers.find((p) => p.id === ch)?.name || 'Peer';
    const timerId = window.setTimeout(() => {
      pendingChatTimers.delete(timerId);
      pendingTypingBubbles.delete(typing);
      typing.remove();
      store.dispatch({
        type: 'PUSH_CHAT_MESSAGE',
        channel: ch,
        message: {
          cls: 'in',
          from: replyFrom,
          text: `Received "${txt.slice(0, 32)}" over local Wi-Fi.`,
        },
        markUnreadIfInactive: true,
      });
    }, 460);
    pendingChatTimers.add(timerId);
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
    store.dispatch({ type: 'SET_RINGING', ringing: true });
    toast('Ringing nearby devices');
  });
  document.getElementById('ring-stop-btn')?.addEventListener('click', () => {
    store.dispatch({ type: 'SET_RINGING', ringing: false });
  });

  // Tools
  document.getElementById('room-name-input')?.addEventListener('input', (e) => {
    store.dispatch({ type: 'SET_ROOM_NAME', name: e.target.value });
  });
  document.getElementById('limit-dec')?.addEventListener('click', () => {
    store.dispatch({ type: 'ADJUST_LIMIT', delta: -1 });
  });
  document.getElementById('limit-inc')?.addEventListener('click', () => {
    store.dispatch({ type: 'ADJUST_LIMIT', delta: 1 });
  });
  const pendingReq = document.getElementById('pending-req');
  document.getElementById('approve-peer-btn')?.addEventListener('click', () => {
    store.dispatch({ type: 'APPROVE_PENDING_PEER' });
    toast('Approved iPad Air');
  });
  document.getElementById('deny-peer-btn')?.addEventListener('click', () => {
    store.dispatch({ type: 'DENY_PENDING_PEER' });
    toast('Denied iPad Air');
  });
  document.querySelectorAll('[data-demo-toggle]').forEach((sw) =>
    sw.addEventListener('click', () => {
      const k = sw.dataset.demoToggle;
      store.dispatch({ type: 'TOGGLE_SETTING', key: k });
      toast(
        `${k.toUpperCase()}: ${store.getState().toggles[k] ? 'ON' : 'OFF'}`,
      );
    }),
  );
  const pinBoxes = Array.from(document.querySelectorAll('.demo-pin-box'));
  pinBoxes.forEach((box, idx) => {
    box.addEventListener('input', () => {
      box.value = box.value.replace(/\D/g, '').slice(0, 1);
      const nextPin = pinBoxes.map((b) => b.value || '0').join('');
      store.dispatch({ type: 'SET_PIN', pin: nextPin });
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
    box.addEventListener('blur', () => {
      const digit = store.getState().pin[idx] || '0';
      if (box.value !== digit) box.value = digit;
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
  function renderDemoTab(
    s = store.getState(),
    { scrollIntoView = false } = {},
  ) {
    const next = DEMO_TABS.includes(s.activeDemoTab)
      ? s.activeDemoTab
      : 'transfer';
    let active = null;
    demoTabs.forEach((t) => {
      const m = t.dataset.demo === next;
      t.classList.toggle('is-active', m);
      t.setAttribute('aria-selected', String(m));
      t.setAttribute('tabindex', m ? '0' : '-1');
      if (m) active = t;
    });
    demoPanels.forEach((p) => {
      p.hidden = p.dataset.demoPanel !== next;
    });
    if (active) {
      if (scrollIntoView && typeof active.scrollIntoView === 'function') {
        active.scrollIntoView({ inline: 'nearest', block: 'nearest' });
      }
      window.requestAnimationFrame(() => {
        syncDemoSlider(active);
        updateDemoTabFades();
      });
    }
  }
  demoTabs.forEach((t, idx) => {
    t.addEventListener('click', () =>
      store.dispatch({
        type: 'SET_DEMO_TAB',
        tab: t.dataset.demo,
        scrollIntoView: true,
      }),
    );
    t.addEventListener('keydown', (e) => {
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      let nextIdx = -1;
      if (e.key === 'ArrowRight') nextIdx = (idx + 1) % demoTabs.length;
      else if (e.key === 'ArrowLeft')
        nextIdx = (idx - 1 + demoTabs.length) % demoTabs.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = demoTabs.length - 1;
      if (nextIdx === -1) return;
      e.preventDefault();
      const nextTab = demoTabs[nextIdx];
      store.dispatch({
        type: 'SET_DEMO_TAB',
        tab: nextTab.dataset.demo,
        scrollIntoView: true,
      });
      nextTab.focus();
    });
  });

  // Pair Modal & Live Join URL Renderer (single source of truth via store.getJoinUrl())
  const pairModal = document.getElementById('pair-modal');
  function renderJoinUrlViews(s = store.getState()) {
    const url = store.getJoinUrl();
    const pairDisplay = document.getElementById('pair-url-display');
    const demoBarUrl = document.getElementById('demo-bar-url');
    if (pairDisplay) pairDisplay.textContent = url;
    if (demoBarUrl) demoBarUrl.textContent = url;

    const modalQrSvg = document.getElementById('modal-qr-svg');
    if (modalQrSvg) {
      modalQrSvg.setAttribute(
        'aria-label',
        `QR code to join AirBridge room at ${url}`,
      );
      renderQr(
        modalQrSvg,
        s.qrSeed + url.length + (s.pairProto === 'https' ? 7 : 3),
      );
    }

    const bentoQrSvg = document.getElementById('bento-qr-svg');
    if (bentoQrSvg) {
      bentoQrSvg.setAttribute(
        'aria-label',
        `QR code to join AirBridge room at ${url}`,
      );
      renderQr(
        bentoQrSvg,
        s.qrSeed + url.length + (s.pairProto === 'https' ? 7 : 0),
      );
    }

    syncPressedGroup(
      '[data-pair-proto]',
      (x) => x.dataset.pairProto === s.pairProto,
    );
    syncPressedGroup(
      '[data-pair-host]',
      (x) => x.dataset.pairHost === s.pairHost,
    );
  }
  const openPairBtn = document.getElementById('open-pair-modal');
  const mobilePairBtn = document.getElementById('mobile-pair-btn');
  function openPairModal(opener, fallbackSelector = '#open-pair-modal') {
    if (!pairModal) return;
    renderJoinUrlViews();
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
  const pairCopyBtn = document.getElementById('pair-copy-btn');
  const pairCopyStatus = document.getElementById('pair-copy-status');
  const pairUrlDisplay = document.getElementById('pair-url-display');
  const pairToggles = pairModal?.querySelector('.pair-toggles') || null;
  const pairModeGroup = pairModal?.querySelector('.pair-mode-tabs') || null;
  let pairMode = 'qr';
  function setPairMode(mode) {
    pairMode = mode === 'code' ? 'code' : 'qr';
    const isQr = pairMode === 'qr';
    syncPressedGroup(
      '[data-pair-mode]',
      (x) => x.dataset.pairMode === pairMode,
    );
    syncPillGroup(pairModeGroup);
    const qrPane = document.getElementById('pair-qr-pane');
    const codePane = document.getElementById('pair-code-pane');
    if (qrPane) qrPane.hidden = !isQr;
    if (codePane) codePane.hidden = isQr;
    if (pairUrlDisplay) pairUrlDisplay.hidden = !isQr;
    if (pairToggles) pairToggles.hidden = !isQr;
    if (pairCopyBtn) {
      const prevTimer = copyButtonTimers.get(pairCopyBtn);
      if (prevTimer) {
        window.clearTimeout(prevTimer);
        copyButtonTimers.delete(pairCopyBtn);
      }
      pairCopyBtn.classList.remove('is-copy-error');
      delete pairCopyBtn.dataset.copyState;
      pairCopyBtn.textContent = isQr ? 'Copy join link' : 'Copy 6-digit code';
    }
    if (pairCopyStatus) pairCopyStatus.textContent = '';
    hideInlineCopyFallback(pairModal?.querySelector('.modal-box') || null);
  }
  document.querySelectorAll('[data-pair-mode]').forEach((b) =>
    b.addEventListener('click', () => {
      setPairMode(b.dataset.pairMode);
    }),
  );
  document.querySelectorAll('[data-pair-proto]').forEach((b) =>
    b.addEventListener('click', () => {
      store.dispatch({ type: 'SET_PAIR_PROTO', proto: b.dataset.pairProto });
      syncPillGroup(b.closest('.seg-group'));
    }),
  );
  document.querySelectorAll('[data-pair-host]').forEach((b) =>
    b.addEventListener('click', () => {
      store.dispatch({ type: 'SET_PAIR_HOST', host: b.dataset.pairHost });
      syncPillGroup(b.closest('.seg-group'));
    }),
  );
  pairCopyBtn?.addEventListener('click', () => {
    const modalBox = pairModal?.querySelector('.modal-box') || null;
    if (pairMode === 'code') {
      const code =
        document.getElementById('pair-code-display')?.textContent?.trim() ||
        '482 916';
      copyWithFeedback({
        text: code,
        trigger: pairCopyBtn,
        idleLabel: 'Copy 6-digit code',
        copiedLabel: 'Copied 6-digit code',
        errorLabel: 'Copy failed',
        successToast: `Copied code ${code}`,
        errorToast: 'Clipboard blocked: select and copy 6-digit code below',
        statusEl: pairCopyStatus,
        statusSuccessText: `Copied code ${code}`,
        statusErrorText: `Clipboard blocked. Select and copy ${code} manually.`,
        fallbackHost: modalBox,
        durationMs: 1800,
      });
      return;
    }
    const url = store.getJoinUrl();
    copyWithFeedback({
      text: url,
      trigger: pairCopyBtn,
      idleLabel: 'Copy join link',
      copiedLabel: 'Copied join link',
      errorLabel: 'Copy failed',
      successToast: `Copied ${url}`,
      errorToast: 'Clipboard blocked: select and copy join link below',
      statusEl: pairCopyStatus,
      statusSuccessText: `Copied ${url}`,
      statusErrorText: `Clipboard blocked. Select and copy ${url} manually.`,
      fallbackHost: modalBox,
      durationMs: 1800,
    });
  });

  // Playground PIN & Quick-reply Chat renderers
  const bentoPinForm = document.getElementById('bento-pin-form');
  const bentoPinInput = document.getElementById('bento-pin-input');
  const bentoPinBtn = document.getElementById('bento-pin-btn');
  const bentoPinStatus = document.getElementById('bento-pin-status');

  function setPinStatusContent(statusEl, text, colorVar) {
    if (!statusEl) return;
    statusEl.textContent = '';
    const dot = document.createElement('i');
    dot.className = 'live-dot';
    dot.setAttribute('aria-hidden', 'true');
    statusEl.append(dot, document.createTextNode(text));
    statusEl.style.color = colorVar || '';
  }

  function renderBentoPin(s = store.getState()) {
    const pinState = store.getPinState();
    if (bentoPinInput) {
      bentoPinInput.placeholder = pinState.required ? pinState.pin : 'OFF';
      bentoPinInput.disabled = !pinState.required;
    }
    if (bentoPinBtn) {
      bentoPinBtn.disabled = !pinState.required;
    }
    if (!bentoPinStatus) return;
    if (!pinState.required || pinState.status === 'disabled') {
      setPinStatusContent(
        bentoPinStatus,
        'Room PIN disabled · Open access',
        'var(--ink-2)',
      );
      return;
    }
    if (pinState.status === 'unlocked') {
      setPinStatusContent(
        bentoPinStatus,
        `Unlocked · Matches ${s.pin}`,
        'var(--green)',
      );
      return;
    }
    if (pinState.status === 'error') {
      setPinStatusContent(
        bentoPinStatus,
        `Wrong PIN (try ${s.pin})`,
        'var(--rose)',
      );
      return;
    }
    setPinStatusContent(bentoPinStatus, 'Locked · Enter PIN', '');
  }

  const bentoFeed = document.getElementById('bento-chat-feed');
  function renderBentoChatFeed(s = store.getState()) {
    if (!bentoFeed) return;
    bentoFeed.textContent = '';
    s.bentoChatFeed.forEach((msg) => {
      const d = document.createElement('div');
      d.className = `mini-msg ${msg.cls}`;
      d.textContent = msg.text;
      bentoFeed.appendChild(d);
    });
    bentoFeed.scrollTop = bentoFeed.scrollHeight;
  }

  const pinPreviewLabel = document.querySelector('.demo-pin-preview > span');
  function syncPinBoxes(s = store.getState(), { force = false } = {}) {
    const pinEnabled = Boolean(s.toggles.pin);
    if (pinPreviewLabel) {
      pinPreviewLabel.textContent = pinEnabled
        ? 'ACTIVE ROOM PIN'
        : 'ROOM PIN DISABLED';
    }
    pinBoxes.forEach((b, i) => {
      b.disabled = !pinEnabled;
      const digit = s.pin[i] || '0';
      if ((force || document.activeElement !== b) && b.value !== digit) {
        b.value = digit;
      }
    });
  }

  function syncControlsFromState(s = store.getState()) {
    if (ringBanner) ringBanner.hidden = !s.ringing;
    if (pendingReq) {
      pendingReq.hidden = s.pendingDecision !== 'pending';
      const pendingSub = pendingReq.querySelector('span');
      if (pendingSub) {
        pendingSub.textContent = s.toggles.approval
          ? 'Safari · 192.168.1.20 · Host approval required'
          : 'Safari · 192.168.1.20 · Auto-join enabled (approval off)';
      }
    }
    const rnInp = document.getElementById('room-name-input');
    if (rnInp && rnInp.value !== s.roomName) rnInp.value = s.roomName;
    const rnLbl = document.getElementById('demo-room-label');
    if (rnLbl) rnLbl.textContent = s.roomName;
    const rlVal = document.getElementById('room-limit-val');
    if (rlVal) rlVal.textContent = String(s.limit);
    syncPinBoxes(s);
    document.querySelectorAll('[data-demo-toggle]').forEach((sw) => {
      const k = sw.dataset.demoToggle;
      const on = Boolean(s.toggles[k]);
      sw.classList.toggle('is-on', on);
      sw.setAttribute('aria-pressed', String(on));
    });
    const vt = document.getElementById('vault-view-toggle');
    if (vt) vt.textContent = s.vaultGrid ? 'List' : 'Grid';
    document.querySelectorAll('[data-vfilter]').forEach((x) => {
      const active = x.dataset.vfilter === s.vaultFilter;
      x.classList.toggle('is-active', active);
      x.setAttribute('aria-pressed', String(active));
    });
    const ipInp = document.getElementById('qs-ip');
    const portInp = document.getElementById('qs-port');
    if (ipInp && document.activeElement !== ipInp) ipInp.value = s.qsIp;
    if (portInp && document.activeElement !== portInp) portInp.value = s.qsPort;
    renderDlFilter(s);
    syncEncryptUI(s);
    renderJoinUrlViews(s);
    renderBentoPin(s);
    renderBentoChatFeed(s);
    renderTransferSlot(s);
  }

  // Interactive Bento Widgets
  let bentoPct = 48,
    bentoPaused = false;
  const bentoBar = document.getElementById('live-xfer-bar');
  const bentoPctEl = document.getElementById('live-xfer-pct');
  const bentoMeta = document.getElementById('live-xfer-meta');
  const bentoPauseBtn = document.getElementById('bento-pause-btn');
  function resetBentoTransfer() {
    bentoPct = 48;
    bentoPaused = false;
    if (bentoBar) {
      bentoBar.style.width = '48%';
      bentoBar.setAttribute('aria-valuenow', '48');
    }
    if (bentoPctEl) bentoPctEl.textContent = '48%';
    if (bentoMeta) bentoMeta.textContent = '128 MB · 118 MB/s · Local LAN';
    if (bentoPauseBtn) {
      bentoPauseBtn.textContent = 'Pause';
      bentoPauseBtn.disabled = Boolean(reduced);
      if (reduced) bentoPauseBtn.setAttribute('aria-disabled', 'true');
      else bentoPauseBtn.removeAttribute('aria-disabled');
    }
  }
  if (reduced && bentoPauseBtn) {
    bentoPauseBtn.disabled = true;
    bentoPauseBtn.setAttribute('aria-disabled', 'true');
  }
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
  bentoPauseBtn?.addEventListener('click', (e) => {
    if (reduced) return;
    bentoPaused = !bentoPaused;
    e.target.textContent = bentoPaused ? 'Resume' : 'Pause';
  });
  document.getElementById('bento-replay-btn')?.addEventListener('click', () => {
    if (reduced) {
      bentoPct = 100;
      bentoPaused = false;
      if (bentoBar) {
        bentoBar.style.width = '100%';
        bentoBar.setAttribute('aria-valuenow', '100');
      }
      if (bentoPctEl) bentoPctEl.textContent = 'Saved';
      if (bentoMeta) bentoMeta.textContent = '128 MB · Delivered locally';
      return;
    }
    bentoPct = 0;
    bentoPaused = false;
    if (bentoBar) {
      bentoBar.style.width = '0%';
      bentoBar.setAttribute('aria-valuenow', '0');
    }
    if (bentoPctEl) bentoPctEl.textContent = '0%';
    if (bentoMeta) bentoMeta.textContent = '128 MB · 112 MB/s · Local LAN';
    if (bentoPauseBtn) bentoPauseBtn.textContent = 'Pause';
  });

  // Reset Demo (clears saved sandbox edits, keeps site theme/accent preferences)
  document.getElementById('reset-demo-btn')?.addEventListener('click', () => {
    stopTransferTimers();
    clearPendingDemoChat();
    clearToast();
    clearAllCopyFallbacks();
    resetBentoTransfer();
    setPairMode('qr');
    const vs = document.getElementById('vault-search');
    const cs = document.getElementById('clip-search');
    if (vs) vs.value = '';
    if (cs) cs.value = '';
    if (bentoPinInput) bentoPinInput.value = '';
    store.dispatch({ type: 'RESET_DEMO' });
    syncAllPillGroups();
    toast('Demo reset');
  });

  document.getElementById('bento-qr-rotate')?.addEventListener('click', () => {
    store.dispatch({ type: 'ROTATE_QR' });
    toast('Rotated QR ticket');
  });
  const bentoQrCopyBtn = document.getElementById('bento-qr-copy');
  bentoQrCopyBtn?.addEventListener('click', () => {
    const url = store.getJoinUrl();
    const host = bentoQrCopyBtn.closest('.mini-qr-box');
    copyWithFeedback({
      text: url,
      trigger: bentoQrCopyBtn,
      idleLabel: 'Copy URL',
      copiedLabel: 'Copied',
      errorLabel: 'Copy failed',
      successToast: `Copied ${url}`,
      errorToast: 'Clipboard blocked: select and copy join URL below',
      fallbackHost: host,
      durationMs: 1400,
    });
  });

  bentoPinForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    const pinStateBefore = store.getPinState();
    if (!pinStateBefore.required) {
      toast('Room PIN is currently disabled');
      return;
    }
    const val = bentoPinInput?.value.trim() || '';
    store.dispatch({ type: 'VERIFY_PIN', attempt: val });
    const pinState = store.getPinState();
    if (pinState.status === 'unlocked') {
      toast('Room PIN verified');
    } else {
      bentoPinInput?.classList.remove('pin-shake');
      void bentoPinInput?.offsetWidth;
      bentoPinInput?.classList.add('pin-shake');
      toast('PIN mismatch');
    }
  });

  document.querySelectorAll('[data-quick-say]').forEach((b) =>
    b.addEventListener('click', () => {
      store.dispatch({ type: 'SEND_QUICK_REPLY', text: b.dataset.quickSay });
      toast('Sent to Room Broadcast');
    }),
  );

  // Download OS filter
  function renderDlFilter(s = store.getState()) {
    const next = DL_FILTERS.includes(s.dlFilter) ? s.dlFilter : 'all';
    document.querySelectorAll('[data-dlfilter]').forEach((x) => {
      const active = x.dataset.dlfilter === next;
      x.classList.toggle('is-active', active);
      x.setAttribute('aria-pressed', String(active));
    });
    syncPillGroup(document.getElementById('dl-filters'));
    document.querySelectorAll('.dl-card .vault-row').forEach((r) => {
      r.hidden = next !== 'all' && r.dataset.osCat !== next;
    });
    document.querySelectorAll('.dl-beta-install[data-os-cat]').forEach((el) => {
      const cats = (el.dataset.osCat || '').trim().split(/\s+/).filter(Boolean);
      const shouldHide = next !== 'all' && !cats.includes(next);
      el.hidden = shouldHide;
      if (shouldHide) hideInlineCopyFallback(el);
    });
    document.querySelectorAll('.gatekeeper-card[data-os-cat]').forEach((c) => {
      c.hidden = next !== 'all' && c.dataset.osCat !== next;
    });
  }
  document.querySelectorAll('[data-dlfilter]').forEach((b) =>
    b.addEventListener('click', () => {
      hasManualDlFilter = true;
      store.dispatch({ type: 'SET_DL_FILTER', filter: b.dataset.dlfilter });
      animateRows('.dl-card .vault-row');
    }),
  );

  // Quickstart terminal with live IP/Port from store
  const termBox = document.getElementById('term-tablist');
  const termSlider = document.getElementById('term-slider');
  const termTabs = Array.from(document.querySelectorAll('.term-tab'));
  const termPanel = document.getElementById('term-panel');
  const termCode = document.getElementById('term-code');
  const termNote = document.getElementById('term-note');
  function getCmds(s = store.getState()) {
    const joinUrl = store.getJoinUrl();
    const port = (s.qsPort || '').trim() || DEFAULT_QS_PORT;
    return {
      standalone: {
        code: '# macOS (Apple Silicon)\ntar -xf AirBridge-v1.2.0-macos-arm64.tar.xz\n./AirBridge-macos-arm64\n\n# Linux (x64)\ntar -xf AirBridge-v1.2.0-linux-x64.tar.xz\n./AirBridge-linux-x64',
        note: `Opens on ${joinUrl} and saves files to ~/Downloads/AirBridge.`,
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
        code: `airbridge send ./video.mp4 --url ${joinUrl}\nairbridge clipboard "https://example.com"\nairbridge peers --url ${joinUrl} --pin ${s.pin}`,
        note: 'Uses your live Room PIN, IP, and port from the sandbox above.',
      },
    };
  }
  function renderTerm(s = store.getState()) {
    const curTerm = TERM_TABS.includes(s.activeTermTab)
      ? s.activeTermTab
      : 'standalone';
    const e = getCmds(s)[curTerm];
    if (termCode) termCode.textContent = e.code;
    if (termNote) termNote.textContent = e.note;
    let active = null;
    termTabs.forEach((t) => {
      const m = t.dataset.term === curTerm;
      t.classList.toggle('is-active', m);
      t.setAttribute('aria-selected', String(m));
      t.setAttribute('tabindex', m ? '0' : '-1');
      if (m) active = t;
    });
    if (active) {
      if (termPanel && active.id) {
        termPanel.setAttribute('aria-labelledby', active.id);
      }
      slide(termBox, termSlider, active);
    }
  }
  termTabs.forEach((t, idx) => {
    t.addEventListener('click', () =>
      store.dispatch({ type: 'SET_TERM_TAB', tab: t.dataset.term }),
    );
    t.addEventListener('keydown', (e) => {
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      let nextIdx = -1;
      if (e.key === 'ArrowRight') nextIdx = (idx + 1) % termTabs.length;
      else if (e.key === 'ArrowLeft')
        nextIdx = (idx - 1 + termTabs.length) % termTabs.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = termTabs.length - 1;
      if (nextIdx === -1) return;
      e.preventDefault();
      const nextTab = termTabs[nextIdx];
      store.dispatch({ type: 'SET_TERM_TAB', tab: nextTab.dataset.term });
      nextTab.focus();
    });
  });
  document.getElementById('qs-ip')?.addEventListener('input', (e) => {
    store.dispatch({ type: 'SET_QS_IP', ip: e.target.value });
  });
  document.getElementById('qs-port')?.addEventListener('input', (e) => {
    store.dispatch({ type: 'SET_QS_PORT', port: e.target.value });
  });
  const copyTermBtn = document.getElementById('copy-term');
  copyTermBtn?.addEventListener('click', () => {
    const s = store.getState();
    const curTerm = TERM_TABS.includes(s.activeTermTab)
      ? s.activeTermTab
      : 'standalone';
    const termCard = copyTermBtn.closest('.term-card');
    copyWithFeedback({
      text: getCmds(s)[curTerm].code,
      trigger: copyTermBtn,
      labelEl: document.getElementById('copy-label'),
      idleLabel: 'Copy',
      copiedLabel: 'Copied',
      errorLabel: 'Copy failed',
      successToast: 'Commands copied',
      errorToast: 'Clipboard blocked: select and copy commands below',
      fallbackHost: termCard,
      fallbackInsertBefore: termNote,
      copiedClass: 'is-copied',
      durationMs: 1600,
    });
  });

  // Subscribe UI renderers to the reactive store
  store.subscribe((s, action) => {
    switch (action.type) {
      case 'SET_QS_IP':
      case 'SET_QS_PORT':
      case 'SET_PAIR_PROTO':
      case 'SET_PAIR_HOST':
      case 'ROTATE_QR':
        renderJoinUrlViews(s);
        renderTerm(s);
        break;
      case 'SET_PIN':
        syncPinBoxes(s);
        renderBentoPin(s);
        renderTerm(s);
        break;
      case 'VERIFY_PIN':
        renderBentoPin(s);
        renderTerm(s);
        break;
      case 'TOGGLE_SETTING':
      case 'TOGGLE_E2EE':
        syncControlsFromState(s);
        break;
      case 'ENQUEUE_TRANSFERS':
      case 'START_NEXT_TRANSFER':
      case 'UPDATE_TRANSFER_PROGRESS':
      case 'FINISH_TRANSFER_DISPLAY':
        renderTransferSlot(s);
        break;
      case 'COMPLETE_ACTIVE_TRANSFER':
        renderTransferSlot(s);
        renderVault(s);
        break;
      case 'REMOVE_VAULT_ITEM':
      case 'RESTORE_VAULT_ITEM':
      case 'SET_VAULT_QUERY':
        renderVault(s);
        break;
      case 'SET_VAULT_FILTER':
      case 'TOGGLE_VAULT_GRID':
        syncControlsFromState(s);
        renderVault(s);
        break;
      case 'ADD_CLIP':
      case 'DELETE_CLIP':
      case 'SET_CLIP_QUERY':
        renderClips(s);
        break;
      case 'SELECT_CHANNEL':
      case 'PUSH_CHAT_MESSAGE':
        renderChannels(s);
        renderChat(s);
        break;
      case 'SEND_QUICK_REPLY':
        renderBentoChatFeed(s);
        if (s.activeChannel === 'all') renderChat(s);
        break;
      case 'SET_RINGING':
        if (ringBanner) ringBanner.hidden = !s.ringing;
        break;
      case 'SET_ROOM_NAME':
      case 'ADJUST_LIMIT':
      case 'DENY_PENDING_PEER':
        syncControlsFromState(s);
        break;
      case 'APPROVE_PENDING_PEER':
        syncControlsFromState(s);
        renderPeers(s);
        break;
      case 'SET_DEMO_TAB':
        renderDemoTab(s, { scrollIntoView: Boolean(action.scrollIntoView) });
        if (s.activeDemoTab === 'chat') {
          renderChannels(s);
          renderChat(s);
        }
        break;
      case 'SET_TERM_TAB':
        renderTerm(s);
        break;
      case 'SET_DL_FILTER':
        renderDlFilter(s);
        break;
      case 'RESET_DEMO':
        syncControlsFromState(s);
        renderPeers(s);
        renderVault(s);
        renderClips(s);
        renderChat(s);
        renderDemoTab(s, { scrollIntoView: false });
        renderTerm(s);
        break;
      default:
        break;
    }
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
    b.addEventListener('click', () => {
      copyWithFeedback({
        text: b.dataset.copyHash,
        trigger: b,
        idleLabel: 'Copy',
        copiedLabel: 'Copied',
        errorLabel: 'Copy failed',
        successToast: 'SHA-256 hash copied',
        errorToast: 'Clipboard blocked: select and copy SHA-256 hash below',
        fallbackHost: b.closest('.checksum-drawer'),
        durationMs: 1300,
      });
    }),
  );

  document.querySelectorAll('[data-copy-cmd]').forEach((b) =>
    b.addEventListener('click', () => {
      copyWithFeedback({
        text: b.dataset.copyCmd,
        trigger: b,
        idleLabel: 'Copy',
        copiedLabel: 'Copied',
        errorLabel: 'Copy failed',
        successToast: 'Command copied',
        errorToast: 'Clipboard blocked: select and copy command below',
        fallbackHost:
          b.closest('li') ||
          b.closest('.gatekeeper-card') ||
          b.closest('.dl-beta-install'),
        durationMs: 1300,
      });
    }),
  );

  // Declarative FAQ topic table & scored router
  const FAQ_TOPICS = [
    {
      id: 'size',
      label: 'Max file size',
      question: 'What is the maximum file or folder size?',
      answer:
        'Resumable parallel chunking streams files and nested folders up to 10 GB+ without buffering them in browser memory.',
      rules: [
        {
          pattern: /\b(size|limit|limits|max|maximum|large|huge|big)\b/,
          weight: 2,
        },
        { pattern: /\b(\d+\s*gb|gb|gigabyte|gigabytes|tb|mb)\b/, weight: 3 },
        {
          pattern:
            /\b(folder|folders|directory|nested|chunk|chunked|resume|resumable|stream|streaming)\b/,
          weight: 2,
        },
      ],
    },
    {
      id: 'security',
      label: 'Security & PIN',
      question: 'Is it safe on shared office Wi-Fi?',
      answer:
        'Yes. Turn on Office Room Protection for a 4-digit PIN, HMAC httpOnly sessions, Host Approval, and optional AES-256-GCM encryption.',
      rules: [
        { pattern: /\b(pin|passcode|password|approval|approve)\b/, weight: 3 },
        {
          pattern:
            /\b(safe|secure|security|privacy|private|encrypt|encrypted|encryption|e2ee|aes|hmac|https|tls)\b/,
          weight: 3,
        },
        {
          pattern:
            /\b(office|shared\s+wi-?fi|public\s+wi-?fi|room\s+protection)\b/,
          weight: 2,
        },
      ],
    },
    {
      id: 'clipboard',
      label: 'Clipboard sync',
      question: 'Can I sync images via clipboard?',
      answer:
        'Yes. UTF-8 text snippets and screenshots (PNG, JPEG, WebP, GIF) sync over WebSockets. On Linux desktop, install wl-clipboard (Wayland) or xclip (X11).',
      rules: [
        { pattern: /\b(clipboard|copy|paste|snippet|snippets)\b/, weight: 3 },
        {
          pattern:
            /\b(screenshot|screenshots|image|images|png|jpeg|webp|gif)\b/,
          weight: 2,
        },
        { pattern: /\b(wl-clipboard|xclip|wayland|x11)\b/, weight: 3 },
      ],
    },
    {
      id: 'compare',
      label: 'vs LocalSend',
      question: 'How is it different from LocalSend or PairDrop?',
      answer:
        'No phone app install like LocalSend, fully offline self-contained on your machine, plus folder beaming, image clipboard, peer chat, Room PIN, share links, and a CLI.',
      rules: [
        {
          pattern: /\b(localsend|pairdrop|snapdrop|airdrop|wormhole|croc)\b/,
          weight: 4,
        },
        {
          pattern:
            /\b(compare|comparison|different|difference|versus|vs|alternative|better)\b/,
          weight: 2,
        },
      ],
    },
    {
      id: 'gatekeeper',
      label: 'macOS Gatekeeper',
      question:
        'Why does macOS Gatekeeper warn "Apple could not verify AirBridge"?',
      answer:
        'Standalone macOS binaries are currently unsigned. Use the one-line installer to clear quarantine automatically, run xattr -d com.apple.quarantine ./AirBridge-macos-arm64, or click Open Anyway in System Settings -> Privacy & Security.',
      rules: [
        {
          pattern:
            /\b(gatekeeper|quarantine|xattr|unsigned|notarized|notarize|malware)\b/,
          weight: 4,
        },
        {
          pattern:
            /\b(apple\s+could\s+not\s+verify|cannot\s+be\s+opened|open\s+anyway|blocked\s+on\s+mac)\b/,
          weight: 4,
        },
        { pattern: /\b(verify|developer|signature|signed)\b/, weight: 2 },
      ],
    },
    {
      id: 'docker',
      label: 'Docker setup',
      question: 'How do I run AirBridge in Docker?',
      answer:
        'Run ghcr.io/ursishant/airbridge:latest with --network host (so LAN discovery and mDNS work automatically), -e PORT=5050, and a volume mount to /app/uploads.',
      rules: [
        {
          pattern:
            /\b(docker|dockerfile|compose|container|containers|ghcr|podman)\b/,
          weight: 4,
        },
        {
          pattern: /\b(network\s+host|volume|mount|self-?host|server)\b/,
          weight: 2,
        },
      ],
    },
    {
      id: 'cli',
      label: 'CLI usage',
      question: 'Does AirBridge have a CLI for scripting transfers?',
      answer:
        'Yes. Use commands like airbridge send ./file --url <url>, airbridge clipboard "text", and airbridge peers --url <url> --pin <pin> for terminal and automated workflows.',
      rules: [
        {
          pattern:
            /\b(cli|command\s+line|terminal|script|scripting|shell|bash|headless)\b/,
          weight: 3,
        },
        {
          pattern:
            /\b(airbridge\s+send|airbridge\s+peers|airbridge\s+clipboard|--pin|--url)\b/,
          weight: 4,
        },
      ],
    },
    {
      id: 'os',
      label: 'Supported OS',
      question: 'Which operating systems and devices are supported?',
      answer:
        'Standalone host binaries run on macOS (Apple Silicon & Intel), Windows 10/11 (x64), and Linux (x64 & ARM64 / Raspberry Pi). iPhone, iPad, and Android connect directly in Safari or Chrome with zero app install.',
      rules: [
        {
          pattern:
            /\b(os|operating\s+system|platform|platforms|support|supported|compatible|compatibility)\b/,
          weight: 2,
        },
        {
          pattern:
            /\b(macos|mac|windows|linux|ubuntu|debian|fedora|arch|raspberry\s+pi|arm64|iphone|ipad|ios|android|phone|mobile|safari|chrome)\b/,
          weight: 3,
        },
      ],
    },
  ];
  const FAQ_BY_ID = Object.fromEntries(FAQ_TOPICS.map((t) => [t.id, t]));
  const FAQ_MIN_SCORE = 2;

  function matchFaqTopic(query) {
    const normalized = String(query || '')
      .toLowerCase()
      .replace(/[^\w\s-]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!normalized) return null;
    let best = null;
    let bestScore = 0;
    for (const topic of FAQ_TOPICS) {
      let score = 0;
      for (const rule of topic.rules) {
        if (rule.pattern.test(normalized)) {
          score += rule.weight;
        }
      }
      if (score > bestScore) {
        bestScore = score;
        best = topic;
      }
    }
    return bestScore >= FAQ_MIN_SCORE ? best : null;
  }

  const chatMsgs = document.getElementById('chat-messages');
  const initFaqNodes = chatMsgs ? chatMsgs.cloneNode(true).childNodes : [];
  function pushFaq(cls, txt) {
    const d = document.createElement('div');
    d.className = `bubble ${cls}`;
    d.textContent = txt;
    chatMsgs.appendChild(d);
    chatMsgs.scrollTop = chatMsgs.scrollHeight;
    return d;
  }
  function replyFaqWithTyping(text, { suggestions = null } = {}) {
    const t = makeTypingBubble('bubble in');
    chatMsgs.appendChild(t);
    chatMsgs.scrollTop = chatMsgs.scrollHeight;
    window.setTimeout(() => {
      t.remove();
      const bubble = pushFaq('in', text);
      if (Array.isArray(suggestions) && suggestions.length) {
        const wrap = document.createElement('div');
        wrap.className = 'faq-suggestions';
        wrap.setAttribute('role', 'group');
        wrap.setAttribute('aria-label', 'Suggested FAQ topics');
        suggestions.forEach((topic) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'q-pill apple-press';
          btn.dataset.faqSuggest = topic.id;
          btn.textContent = topic.label;
          btn.addEventListener('click', () => askFaqTopic(topic.id));
          wrap.appendChild(btn);
        });
        bubble.appendChild(wrap);
        chatMsgs.scrollTop = chatMsgs.scrollHeight;
      }
    }, 360);
  }
  function askFaqTopic(id) {
    const topic = FAQ_BY_ID[id];
    if (!topic) return;
    pushFaq('out', topic.question);
    replyFaqWithTyping(topic.answer);
  }
  document
    .querySelectorAll('.q-pill[data-q]')
    .forEach((b) =>
      b.addEventListener('click', () => askFaqTopic(b.dataset.q)),
    );
  document.getElementById('chat-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const inp = document.getElementById('chat-input');
    const q = inp.value.trim();
    if (!q) return;
    inp.value = '';
    pushFaq('out', q);
    const matched = matchFaqTopic(q);
    if (matched) {
      replyFaqWithTyping(matched.answer);
    } else {
      replyFaqWithTyping(
        "I don't have a specific answer for that yet. Pick a topic below to explore:",
        { suggestions: FAQ_TOPICS },
      );
    }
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

  function osKeyToCategory(osKey) {
    if (!osKey || osKey === 'mobile') return null;
    if (osKey.startsWith('macos-')) return 'macos';
    if (osKey.startsWith('windows-')) return 'windows';
    if (osKey.startsWith('linux-')) return 'linux';
    return null;
  }

  function prioritizeSetupCard(osCat) {
    if (!osCat) return;
    const cards = Array.from(
      document.querySelectorAll('#downloads .gatekeeper-card[data-os-cat]'),
    );
    if (cards.length < 2) return;
    const target = cards.find((c) => c.dataset.osCat === osCat);
    const first = cards[0];
    if (!target || target === first || !first.parentNode) return;
    first.parentNode.insertBefore(target, first);
  }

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
    const osCat = osKeyToCategory(osKey);
    if (osCat) {
      prioritizeSetupCard(osCat);
      if (!hasSavedDlFilter && !hasManualDlFilter) {
        store.dispatch({
          type: 'SET_DL_FILTER',
          filter: osCat,
          persist: false,
        });
      }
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
  const bootState = store.getState();
  syncControlsFromState(bootState);
  renderPeers(bootState);
  renderVault(bootState);
  renderClips(bootState);
  renderChat(bootState);
  renderDemoTab(bootState, { scrollIntoView: false });
  renderTerm(bootState);
  renderJoinUrlViews(bootState);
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
