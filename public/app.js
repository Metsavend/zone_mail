const DEFAULT_SMART_RULES = [
  {
    id: 'invoices',
    name: 'Arved ja maksed',
    color: '#22c55e',
    keywords: ['arve', 'invoice', 'maksed', 'makse', 'lhv', 'swedbank', 'seb', 'enefit', 'elektrilevi', 'telia', 'elisa', 'tele2', 'kindlustus', 'maksekeskus', 'kviitung', 'receipt', 'tellimus']
  },
  {
    id: 'github',
    name: 'GitHub & Arendus',
    color: '#8b5cf6',
    keywords: ['github.com', 'notifications@github', 'gitlab', 'pull request', 'issue #', 'discussion #', 'commit', 'nbt-aacp']
  },
  {
    id: 'notifications',
    name: 'Teavitused',
    color: '#3b82f6',
    keywords: ['no-reply', 'noreply', 'teavitus', 'notification', 'zone.ee', 'turva', 'security', 'alert', 'cvkeskus']
  },
  {
    id: 'newsletters',
    name: 'Uudiskirjad & Pakkumised',
    color: '#f59e0b',
    keywords: ['newsletter', 'pakkumine', 'soodustus', 'kampaania', 'digest', 'minuvalik', 'quora', 'uudiskiri', 'unsubscribe']
  },
  {
    id: 'aliexpress',
    name: 'AliExpress',
    color: '#ef4444',
    keywords: ['aliexpress', 'cainiao', 'alibaba']
  }
];

const state = {
  userEmail: '',
  demo: false,
  folders: [],
  currentFolder: 'INBOX',
  activeCategory: '__auto__', // '__auto__' picks freshest category on first load; 'all' | '__other__' | rule.id
  activeFilter: 'all', // 'all' | 'unread' | 'starred' | 'attachments'
  searchQuery: '',
  searchInBody: false,
  categoryHistorySearch: false, // true when searching entire mailbox history for active smart category
  loadSeq: 0,
  page: 1,
  limit: Number(localStorage.getItem('zm_page_size')) || 100,
  total: 0,
  messages: [],
  selectedUids: new Set(),
  currentMessage: null,
  paperOverride: null, // null = follow app theme; 'light' | 'dark' = manual override
  rules: loadSmartRules()
};

function loadSmartRules() {
  try {
    const saved = localStorage.getItem('zm_smart_rules');
    if (saved) {
      const parsed = JSON.parse(saved);
      if (Array.isArray(parsed) && parsed.length > 0) {
        if (!localStorage.getItem('zm_added_aliexpress')) {
          const hasAli = parsed.some((r) => r.id === 'aliexpress' || /aliexpress/i.test(r.name));
          if (!hasAli) {
            parsed.push({
              id: 'aliexpress',
              name: 'AliExpress',
              color: '#ef4444',
              keywords: ['aliexpress', 'cainiao', 'alibaba']
            });
            localStorage.setItem('zm_smart_rules', JSON.stringify(parsed));
          }
          localStorage.setItem('zm_added_aliexpress', '1');
        }
        return parsed;
      }
    }
  } catch (_) {}
  return DEFAULT_SMART_RULES;
}

function saveSmartRules() {
  localStorage.setItem('zm_smart_rules', JSON.stringify(state.rules));
}

// --- DOM HELPERS ---
const $ = (id) => document.getElementById(id);

function showToast(msg) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  $('toast-container').appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

async function api(url, options = {}) {
  const headers = {
    'X-Zone-Mail': '1',
    ...(options.headers || {})
  };
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...options,
    headers
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && url !== '/api/login') {
      showLoginView();
    }
    throw new Error(data.error || 'Päring ebaõnnestus');
  }
  return data;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatDateShort(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const isToday = d.toDateString() === now.toDateString();
  if (isToday) {
    return d.toLocaleTimeString('et-EE', { hour: '2-digit', minute: '2-digit' });
  }
  const sameYear = d.getFullYear() === now.getFullYear();
  return d.toLocaleDateString('et-EE', {
    day: 'numeric',
    month: 'short',
    ...(sameYear ? {} : { year: 'numeric' })
  });
}

function formatDateFull(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('et-EE', {
    day: '2-digit',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function formatSize(bytes) {
  if (!bytes) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getAvatarInfo(fromList) {
  const first = (fromList && fromList[0]) || {};
  const label = first.name || first.address || '?';
  const parts = label.replace(/["<>]/g, '').trim().split(/\s+/);
  const initials = parts.length >= 2
    ? (parts[0][0] + parts[1][0]).toUpperCase()
    : label.slice(0, 2).toUpperCase();
  const colors = ['#4f8cff', '#8b5cf6', '#ec4899', '#14b8a6', '#f59e0b', '#10b981', '#6366f1', '#ef4444'];
  let hash = 0;
  for (let i = 0; i < label.length; i++) hash = (hash * 31 + label.charCodeAt(i)) | 0;
  const color = colors[Math.abs(hash) % colors.length];
  return { name: first.name || first.address || 'Tundmatu', address: first.address || '', initials, color };
}

function matchCategories(msg) {
  const haystack = [
    msg.subject || '',
    ...(msg.from || []).map((f) => `${f.name || ''} ${f.address || ''}`),
    msg.snippet || ''
  ].join(' ').toLowerCase();

  return state.rules.filter((rule) =>
    rule.keywords.some((kw) => kw && haystack.includes(kw.toLowerCase()))
  );
}

function folderLabel(folder) {
  if (folder.specialUse === '\\Inbox' || folder.path.toUpperCase() === 'INBOX') return 'Sisendkast';
  if (folder.specialUse === '\\Sent' || /^sent/i.test(folder.name)) return 'Saadetud';
  if (folder.specialUse === '\\Drafts' || /^draft/i.test(folder.name)) return 'Mustandid';
  if (folder.specialUse === '\\Trash' || /^trash/i.test(folder.name)) return 'Prügikast';
  if (folder.specialUse === '\\Junk' || /^junk|spam/i.test(folder.name)) return 'Rämpspost';
  return folder.name;
}

// --- THEME & ACCENT ---
const LIGHT_THEMES = new Set(['light', 'warm']);

function initTheme() {
  const savedTheme = localStorage.getItem('zm_theme') || 'dark';
  const savedAccent = localStorage.getItem('zm_accent') || '#4f8cff';
  applyTheme(savedTheme);
  applyAccent(savedAccent);
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  localStorage.setItem('zm_theme', theme);
  const isLight = LIGHT_THEMES.has(theme);
  state.paperOverride = null; // Reset manual paper override when switching theme
  $('theme-icon-sun').classList.toggle('hidden', isLight);
  $('theme-icon-moon').classList.toggle('hidden', !isLight);
  document.querySelectorAll('[data-theme-choice]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.themeChoice === theme);
  });
  if (state.currentMessage) renderIframeContent(state.currentMessage);
}

function applyAccent(color) {
  document.documentElement.style.setProperty('--accent', color);
  localStorage.setItem('zm_accent', color);
  document.querySelectorAll('[data-accent]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.accent === color);
  });
}

// --- VIEWS ---
function renderMessagesSkeleton(label = 'Laen postkasti kirju…') {
  const rows = Array.from({ length: 9 }, () => `
    <div class="skeleton-row">
      <div class="skel-box skel-avatar"></div>
      <div class="skel-box skel-sender"></div>
      <div class="skel-box skel-subject"></div>
      <div class="skel-box skel-date"></div>
    </div>
  `).join('');
  $('messages-container').innerHTML = `
    <div class="list-loading-banner">
      <div class="spinner"></div>
      <span>${escapeHtml(label)}</span>
    </div>
    ${rows}
  `;
}

function renderSidebarSkeleton() {
  const items = Array.from({ length: 5 }, () => '<div class="skel-box sidebar-skel"></div>').join('');
  if (!$('smart-categories-list').children.length) $('smart-categories-list').innerHTML = items;
  if (!$('folders-list').children.length) $('folders-list').innerHTML = items;
}

function showLoginView() {
  $('boot-loader').classList.add('hidden');
  $('login-view').classList.remove('hidden');
  $('app-view').classList.add('hidden');
}

function showAppView() {
  $('boot-loader').classList.add('hidden');
  $('login-view').classList.add('hidden');
  $('app-view').classList.remove('hidden');
  $('user-email-pill').textContent = state.userEmail;
  $('demo-badge').classList.toggle('hidden', !state.demo);
  renderSidebarSkeleton();
  renderMessagesSkeleton();
}

// --- RENDER SIDEBAR ---
function getSortedSmartViews() {
  const views = state.rules.map((rule) => {
    const matched = state.messages.filter((m) => matchCategories(m).some((c) => c.id === rule.id));
    const latestTs = matched.length > 0 ? new Date(matched[0].date).getTime() : 0;
    return {
      id: rule.id,
      name: rule.name,
      color: rule.color,
      matched,
      latestTs
    };
  });

  const otherMatched = state.messages.filter((m) => matchCategories(m).length === 0);
  const otherLatestTs = otherMatched.length > 0 ? new Date(otherMatched[0].date).getTime() : 0;
  views.push({
    id: '__other__',
    name: 'Muud kirjad',
    color: 'var(--text-muted)',
    matched: otherMatched,
    latestTs: otherLatestTs
  });

  views.sort((a, b) => b.latestTs - a.latestTs);
  return views;
}

function renderSmartCategories() {
  const container = $('smart-categories-list');
  const views = getSortedSmartViews();

  if (state.activeCategory === '__auto__') {
    state.activeCategory = views.length > 0 && views[0].matched.length > 0 ? views[0].id : 'all';
    updateCurrentViewTitle();
  }

  container.innerHTML = views.map((v) => {
    const count = v.matched.length;
    const unreadCount = v.matched.filter((m) => !m.seen).length;
    const latestDate = count > 0 ? formatDateShort(v.matched[0].date) : '';
    const badgeLabel = unreadCount > 0 ? `${unreadCount} / ${count}` : `${count}`;
    return `
      <button class="nav-item ${state.activeCategory === v.id ? 'active' : ''}" data-category="${escapeHtml(v.id)}" title="${count > 0 ? `Viimane kiri: ${formatDateFull(v.matched[0].date)} (${unreadCount} lugemata / ${count} kokku)` : 'Sellel lehel kirju pole'}">
        <span class="nav-item-left">
          <span class="cat-dot" style="background: ${escapeHtml(v.color)}"></span>
          <span class="nav-item-text">
            <span class="nav-item-label">${escapeHtml(v.name)}</span>
            ${latestDate ? `<span class="nav-item-sub">Viimane: ${escapeHtml(latestDate)}</span>` : ''}
          </span>
        </span>
        ${count > 0 ? `<span class="nav-badge ${unreadCount > 0 ? 'has-unread' : ''}">${badgeLabel}</span>` : ''}
      </button>
    `;
  }).join('');

  container.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      const cat = btn.dataset.category;
      const nextCat = state.activeCategory === cat && !state.categoryHistorySearch && !state.searchQuery ? 'all' : cat;
      state.activeCategory = nextCat;
      if (state.searchQuery || state.categoryHistorySearch) {
        state.searchQuery = '';
        state.categoryHistorySearch = false;
        $('search-input').value = '';
        $('search-clear').classList.add('hidden');
        state.page = 1;
        loadMessages();
      } else {
        renderSmartCategories();
        renderMessageList();
        updateCurrentViewTitle();
      }
      $('sidebar').classList.remove('open');
      $('sidebar-backdrop').classList.add('hidden');
    });
  });
}

function renderFolders() {
  const container = $('folders-list');
  const order = { '\\Inbox': 1, '\\Sent': 2, '\\Drafts': 3, '\\Junk': 4, '\\Trash': 5 };
  const sorted = [...state.folders].sort((a, b) => {
    const oa = order[a.specialUse] || (a.path.toUpperCase() === 'INBOX' ? 1 : 99);
    const ob = order[b.specialUse] || (b.path.toUpperCase() === 'INBOX' ? 1 : 99);
    if (oa !== ob) return oa - ob;
    return a.name.localeCompare(b.name);
  });

  container.innerHTML = sorted.map((f) => {
    const active = f.path === state.currentFolder;
    return `
      <button class="nav-item ${active ? 'active' : ''}" data-folder="${escapeHtml(f.path)}">
        <span class="nav-item-left">
          <span class="nav-item-label">${escapeHtml(folderLabel(f))}</span>
        </span>
        ${f.unseen > 0 ? `<span class="nav-badge">${f.unseen}</span>` : ''}
      </button>
    `;
  }).join('');

  container.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.currentFolder = btn.dataset.folder;
      state.activeCategory = 'all';
      state.searchQuery = '';
      state.categoryHistorySearch = false;
      $('search-input').value = '';
      $('search-clear').classList.add('hidden');
      state.page = 1;
      state.selectedUids.clear();
      renderFolders();
      renderSmartCategories();
      loadMessages();
      $('sidebar').classList.remove('open');
      $('sidebar-backdrop').classList.add('hidden');
    });
  });

  // Populate Move-to-folder dropdown
  const moveSel = $('move-folder-select');
  moveSel.innerHTML = '<option value="">Liiguta kausta…</option>' + sorted
    .filter((f) => f.path !== state.currentFolder)
    .map((f) => `<option value="${escapeHtml(f.path)}">${escapeHtml(folderLabel(f))}</option>`)
    .join('');
}

function updateCurrentViewTitle() {
  const folder = state.folders.find((f) => f.path === state.currentFolder);
  const fName = folder ? folderLabel(folder) : state.currentFolder;
  if (state.searchQuery) {
    $('current-view-title').textContent = `${fName} · Otsing: "${state.searchQuery}"`;
  } else if (state.activeCategory === '__other__') {
    $('current-view-title').textContent = `${fName} · Muud kirjad`;
  } else if (state.activeCategory !== 'all' && state.activeCategory !== '__auto__') {
    const rule = state.rules.find((r) => r.id === state.activeCategory);
    const suffix = state.categoryHistorySearch ? ' (kogu ajalugu)' : '';
    $('current-view-title').textContent = rule ? `${fName} · ${rule.name}${suffix}` : fName;
  } else {
    $('current-view-title').textContent = fName;
  }
}

// --- LOAD DATA ---
async function loadFolders(force = false) {
  const data = await api(force ? '/api/folders?refresh=1' : '/api/folders');
  state.folders = data.folders || [];
  renderFolders();
  updateCurrentViewTitle();
}

async function loadMessages() {
  const seq = ++state.loadSeq;
  const label = state.searchQuery
    ? (state.searchInBody ? `Otsin kogu postkasti sisust: "${state.searchQuery}"…` : `Otsin kogu ajaloost: "${state.searchQuery}"…`)
    : (state.categoryHistorySearch ? 'Otsin kategooria kirju kogu ajaloost…' : 'Laen kirju…');
  renderMessagesSkeleton(label);
  updateCurrentViewTitle();

  const params = new URLSearchParams({
    folder: state.currentFolder,
    page: String(state.page),
    limit: String(state.limit),
    filter: state.activeFilter
  });
  if (state.searchQuery) {
    params.set('q', state.searchQuery);
    if (state.searchInBody) params.set('inBody', 'true');
  } else if (state.categoryHistorySearch) {
    const rule = state.rules.find((r) => r.id === state.activeCategory);
    if (rule && rule.keywords.length > 0) {
      params.set('keywords', rule.keywords.join(','));
    }
  }

  try {
    const data = await api(`/api/messages?${params.toString()}`);
    if (seq !== state.loadSeq) return; // Discard stale response
    state.messages = data.messages || [];
    state.total = data.total || 0;
    state.selectedUids.clear();
    updateBulkBar();
    if (!state.searchQuery && !state.categoryHistorySearch) {
      renderSmartCategories();
    }
    renderMessageList();
    renderPagination();
  } catch (err) {
    if (seq !== state.loadSeq) return;
    $('messages-container').innerHTML = `<div class="list-state">${escapeHtml(err.message)}</div>`;
  }
}

function getVisibleMessages() {
  let list = state.messages;
  // When searching across full mailbox history, show ALL matching results regardless of sidebar category!
  if (!state.searchQuery && !state.categoryHistorySearch) {
    if (state.activeCategory === '__other__') {
      list = list.filter((m) => matchCategories(m).length === 0);
    } else if (state.activeCategory !== 'all' && state.activeCategory !== '__auto__') {
      list = list.filter((m) => matchCategories(m).some((c) => c.id === state.activeCategory));
    }
  }
  return list;
}

function renderMessageList() {
  const container = $('messages-container');
  const visible = getVisibleMessages();
  $('list-count-badge').textContent = `${state.total.toLocaleString('et-EE')} kirja`;

  const activeRule =
    !state.searchQuery &&
    !state.categoryHistorySearch &&
    state.activeCategory !== 'all' &&
    state.activeCategory !== '__auto__' &&
    state.activeCategory !== '__other__'
      ? state.rules.find((r) => r.id === state.activeCategory)
      : null;

  const historySearchBtnHtml = activeRule
    ? `<div class="history-search-bar">
         <button type="button" id="search-cat-history-btn" class="btn btn-secondary btn-sm">
           🔍 Otsi kõiki „${escapeHtml(activeRule.name)}“ kirju kogu ajaloost
         </button>
       </div>`
    : '';

  if (visible.length === 0) {
    container.innerHTML = `<div class="list-state">${
      state.searchQuery
        ? `Otsingule „${escapeHtml(state.searchQuery)}“ ei leitud vasteid${state.searchInBody ? '' : ' (proovi linnukest „Ka sisust“)'}.`
        : 'Selle filtriga kirju ei leitud.'
    }</div>${historySearchBtnHtml}`;
    bindHistorySearchBtn();
    return;
  }

  container.innerHTML = visible.map((m) => {
    const av = getAvatarInfo(m.from);
    const cats = matchCategories(m);
    const isSelected = state.currentMessage && state.currentMessage.uid === m.uid && state.currentMessage.folder === state.currentFolder;
    const isChecked = state.selectedUids.has(m.uid);

    const catHtml = cats.slice(0, 2).map((c) =>
      `<span class="cat-chip" style="background:${c.color}22;color:${c.color};border-color:${c.color}44">${escapeHtml(c.name)}</span>`
    ).join('');

    return `
      <div class="msg-row ${m.seen ? '' : 'unread'} ${isSelected ? 'selected' : ''}" data-uid="${m.uid}">
        <div class="msg-row-checks">
          <input type="checkbox" class="msg-check" data-uid="${m.uid}" ${isChecked ? 'checked' : ''} />
          <button class="star-btn ${m.flagged ? 'starred' : ''}" data-uid="${m.uid}" title="Tärn">${m.flagged ? '★' : '☆'}</button>
          <span class="unread-dot" title="${m.seen ? 'Loetud' : 'Lugemata'}"></span>
        </div>
        <div class="avatar" style="background:${av.color}">${escapeHtml(av.initials)}</div>
        <span class="msg-sender">${escapeHtml(av.name)}</span>
        <div class="msg-main">
          <div class="msg-subject-wrap">
            <span class="msg-subject">${escapeHtml(m.subject)}</span>
            ${m.snippet ? `<span class="msg-snippet">— ${escapeHtml(m.snippet)}</span>` : ''}
          </div>
          <div class="msg-tags">
            ${catHtml}
            ${m.hasAttachments ? '<span class="attach-chip-sm" title="Sisaldab manust">📎</span>' : ''}
          </div>
        </div>
        <span class="msg-date">${escapeHtml(formatDateShort(m.date))}</span>
      </div>
    `;
  }).join('') + historySearchBtnHtml;

  bindHistorySearchBtn();

  container.querySelectorAll('.msg-row').forEach((row) => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('.msg-check') || e.target.closest('.star-btn')) return;
      openMessage(Number(row.dataset.uid));
    });
  });

  container.querySelectorAll('.msg-check').forEach((cb) => {
    cb.addEventListener('change', () => {
      const uid = Number(cb.dataset.uid);
      if (cb.checked) state.selectedUids.add(uid);
      else state.selectedUids.delete(uid);
      updateBulkBar();
    });
  });

  container.querySelectorAll('.star-btn').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const uid = Number(btn.dataset.uid);
      const msg = state.messages.find((m) => m.uid === uid);
      if (!msg) return;
      const nextFlagged = !msg.flagged;
      msg.flagged = nextFlagged;
      renderMessageList();
      try {
        await api(`/api/messages/${uid}/flags`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ folder: state.currentFolder, flagged: nextFlagged })
        });
      } catch (err) {
        msg.flagged = !nextFlagged;
        renderMessageList();
        showToast(err.message);
      }
    });
  });
}

function bindHistorySearchBtn() {
  const btn = $('search-cat-history-btn');
  if (btn) {
    btn.addEventListener('click', () => {
      state.categoryHistorySearch = true;
      state.page = 1;
      loadMessages();
    });
  }
}

function renderPagination() {
  const start = state.total === 0 ? 0 : (state.page - 1) * state.limit + 1;
  const end = Math.min(state.total, state.page * state.limit);
  $('pagination-info').textContent = state.total === 0
    ? '0 kirja'
    : `${start.toLocaleString('et-EE')}–${end.toLocaleString('et-EE')} / ${state.total.toLocaleString('et-EE')}`;
  $('prev-page-btn').disabled = state.page <= 1;
  $('next-page-btn').disabled = end >= state.total;
}

function updateBulkBar() {
  const count = state.selectedUids.size;
  $('bulk-bar').classList.toggle('hidden', count === 0);
  $('bulk-count').textContent = `${count} valitud`;
  $('select-all-checkbox').checked = count > 0 && count === getVisibleMessages().length;
}

// --- OPEN & CLOSE MESSAGE DIALOG ---
function closeReaderModal() {
  $('reader-modal').classList.add('hidden');
  closeInlineReply();
  state.currentMessage = null;
  renderMessageList();
}

function openInlineReply({ mode = 'reply', to = '', subject = '', body = '', inReplyTo = '' }) {
  $('inline-reply-mode-label').textContent = mode === 'forward' ? '↪ Edastan kirja' : `↩ Vastan: ${to}`;
  $('inline-to').value = to;
  $('inline-cc').value = '';
  $('inline-subject').value = subject;
  $('inline-body').value = body;
  $('inline-in-reply-to').value = inReplyTo;
  $('inline-files').value = '';
  $('inline-files-label').textContent = '';
  $('inline-send-btn').textContent = mode === 'forward' ? 'Edasta kiri' : 'Saada vastus';
  $('inline-reply-box').classList.remove('hidden');

  // Scroll dialog body smoothly to the inline reply box
  setTimeout(() => {
    $('inline-reply-box').scrollIntoView({ behavior: 'smooth', block: 'end' });
    if (mode === 'forward') $('inline-to').focus();
    else {
      $('inline-body').focus();
      $('inline-body').setSelectionRange(0, 0);
    }
  }, 40);
}

function closeInlineReply() {
  $('inline-reply-box').classList.add('hidden');
}

async function openMessage(uid) {
  closeInlineReply();
  $('reader-modal').classList.remove('hidden');
  $('reader-scroll-body').scrollTop = 0;

  $('detail-subject').textContent = 'Laen kirja…';
  $('detail-categories').innerHTML = '';
  $('detail-attachments').classList.add('hidden');
  const darkLoad = isDarkPaperActive();
  $('email-iframe').style.background = darkLoad ? '#191b20' : '#ffffff';
  $('email-iframe').srcdoc = `<body style="margin:0;background:${darkLoad ? '#191b20' : '#ffffff'};color:${darkLoad ? '#94a3b8' : '#64748b'};font-family:Inter,sans-serif;padding:22px;font-size:14px;">Laen kirja sisu…</body>`;

  try {
    const msg = await api(`/api/messages/${uid}?folder=${encodeURIComponent(state.currentFolder)}`);
    state.currentMessage = msg;

    const listItem = state.messages.find((m) => m.uid === uid);
    if (listItem && !listItem.seen) {
      listItem.seen = true;
      const curFolder = state.folders.find((f) => f.path === state.currentFolder);
      if (curFolder && curFolder.unseen > 0) {
        curFolder.unseen -= 1;
        renderFolders();
      }
      renderSmartCategories();
      renderMessageList();
    } else {
      renderMessageList();
    }

    renderReadingPane(msg);
  } catch (err) {
    $('detail-subject').textContent = 'Viga kirja avamisel';
    $('email-iframe').srcdoc = `<div style="font-family:Inter,sans-serif;padding:20px;color:#ef4444;">${escapeHtml(err.message)}</div>`;
  }
}

function renderReadingPane(msg) {
  const av = getAvatarInfo(msg.from);
  $('detail-subject').textContent = msg.subject;
  $('detail-avatar').textContent = av.initials;
  $('detail-avatar').style.background = av.color;
  $('detail-from-name').textContent = av.name;
  $('detail-from-addr').textContent = av.address ? `<${av.address}>` : '';
  $('detail-to').textContent = (msg.to || []).map((t) => t.name ? `${t.name} <${t.address}>` : t.address).join(', ') || '—';
  $('detail-date').textContent = formatDateFull(msg.date);
  $('toggle-star-btn').textContent = msg.flagged ? '★' : '☆';
  $('toggle-star-btn').style.color = msg.flagged ? 'var(--star)' : '';

  const cats = matchCategories(msg);
  $('detail-categories').innerHTML = cats.map((c) =>
    `<span class="cat-chip" style="background:${c.color}22;color:${c.color};border-color:${c.color}44">${escapeHtml(c.name)}</span>`
  ).join('');

  if (msg.attachments && msg.attachments.length > 0) {
    $('detail-attachments').classList.remove('hidden');
    $('detail-attachments').innerHTML = msg.attachments.map((att) => `
      <a class="attachment-link" href="/api/messages/${msg.uid}/attachments/${att.index}?folder=${encodeURIComponent(msg.folder)}" target="_blank">
        📎 ${escapeHtml(att.filename)} <span class="muted small">${formatSize(att.size)}</span>
      </a>
    `).join('');
  } else {
    $('detail-attachments').classList.add('hidden');
  }

  renderIframeContent(msg);
}

function isDarkPaperActive() {
  if (state.paperOverride) return state.paperOverride === 'dark';
  const curTheme = document.documentElement.getAttribute('data-theme') || 'dark';
  return !LIGHT_THEMES.has(curTheme);
}

function renderIframeContent(msg) {
  const darkPaper = isDarkPaperActive();
  $('email-bg-toggle').textContent = darkPaper ? 'Hele paber' : 'Tume paber';
  $('email-iframe').style.background = darkPaper ? '#191b20' : '#ffffff';

  if (!msg.html) {
    const bg = darkPaper ? '#171b24' : '#ffffff';
    const fg = darkPaper ? '#e2e8f0' : '#1e293b';
    $('email-iframe').srcdoc = `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8" />
<base target="_blank" />
<style>
  body {
    margin: 0;
    padding: 20px 24px;
    background: ${bg};
    color: ${fg};
    font-family: Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    font-size: 14.5px;
    line-height: 1.6;
    word-break: break-word;
  }
  a { color: #4f8cff; }
</style>
</head>
<body><pre style="margin:0;white-space:pre-wrap;font-family:inherit;">${escapeHtml(msg.text || '(Kiri on tühi)')}</pre></body>
</html>`;
    return;
  }

  // Smart dark mode for arbitrary HTML emails: inverts hardcoded white tables & dark inline text
  // while preserving hues (links/badges) and restoring photos/avatars to natural colors.
  const darkCss = darkPaper ? `
  html {
    background: #191b20;
  }
  body {
    background: #ffffff;
    color: #111827;
    min-height: 100vh;
    box-sizing: border-box;
    filter: invert(0.90) hue-rotate(180deg);
  }
  img, video, canvas {
    filter: invert(1.11) hue-rotate(180deg);
  }
  ` : `
  html, body {
    background: #ffffff;
    color: #1e293b;
  }
  `;

  $('email-iframe').srcdoc = `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8" />
<base target="_blank" />
<style>
  html, body {
    margin: 0;
  }
  body {
    padding: 20px 24px;
    font-family: Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    font-size: 14.5px;
    line-height: 1.6;
    word-break: break-word;
  }
  img { max-width: 100%; height: auto; }
  a { color: #2563eb; }
  blockquote { border-left: 3px solid #3b82f6; padding-left: 12px; margin-left: 0; opacity: 0.85; }
  ${darkCss}
</style>
</head>
<body>${msg.html}</body>
</html>`;
}

// --- COMPOSE ---
function openCompose({ title = 'Uus kiri', to = '', subject = '', body = '', inReplyTo = '' } = {}) {
  $('compose-title').textContent = title;
  $('compose-to').value = to;
  $('compose-cc').value = '';
  $('compose-subject').value = subject;
  $('compose-body').value = body;
  $('compose-in-reply-to').value = inReplyTo;
  $('compose-files').value = '';
  $('compose-files-label').textContent = '';
  $('compose-modal').classList.remove('hidden');
  $('compose-to').focus();
}

function closeCompose() {
  $('compose-modal').classList.add('hidden');
}

// --- RULES MODAL ---
function openRulesModal() {
  renderRulesEditor();
  $('rules-modal').classList.remove('hidden');
}

function renderRulesEditor() {
  const list = $('rules-editor-list');
  list.innerHTML = state.rules.map((r) => `
    <div class="rule-row">
      <div class="rule-row-info">
        <span class="cat-dot" style="background:${escapeHtml(r.color)}"></span>
        <div>
          <div><strong>${escapeHtml(r.name)}</strong></div>
          <div class="rule-row-keywords">${escapeHtml(r.keywords.join(', '))}</div>
        </div>
      </div>
      <button class="icon-btn-sm" data-del-rule="${escapeHtml(r.id)}" title="Eemalda">✕</button>
    </div>
  `).join('');

  list.querySelectorAll('[data-del-rule]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.rules = state.rules.filter((r) => r.id !== btn.dataset.delRule);
      if (state.activeCategory === btn.dataset.delRule) state.activeCategory = 'all';
      saveSmartRules();
      renderRulesEditor();
      renderSmartCategories();
      renderMessageList();
    });
  });
}

// --- EVENT LISTENERS ---
function bindEvents() {
  // Login
  $('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('login-error');
    const btn = $('login-submit');
    errEl.classList.add('hidden');
    btn.disabled = true;
    btn.textContent = 'Ühendun Zone.ee serveriga…';

    try {
      const data = await api('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: $('login-email').value.trim(),
          password: $('login-password').value,
          rememberMe: $('login-remember').checked,
          imapHost: $('imap-host').value.trim(),
          imapPort: Number($('imap-port').value),
          smtpHost: $('smtp-host').value.trim(),
          smtpPort: Number($('smtp-port').value)
        })
      });
      state.userEmail = data.email;
      state.demo = false;
      showAppView();
      await Promise.all([loadMessages(), loadFolders()]);
      showToast('Sisse logitud!');
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Logi sisse Zone postkasti';
    }
  });

  // Demo mode
  $('demo-btn').addEventListener('click', async () => {
    try {
      const data = await api('/api/demo', { method: 'POST' });
      state.userEmail = data.email;
      state.demo = true;
      showAppView();
      await Promise.all([loadMessages(), loadFolders()]);
      showToast('Demo-postkast avatud!');
    } catch (err) {
      showToast(err.message);
    }
  });

  // Logout
  $('logout-btn').addEventListener('click', async () => {
    await api('/api/logout', { method: 'POST' }).catch(() => {});
    closeReaderModal();
    showLoginView();
  });

  // Theme & Palette Picker
  $('theme-toggle').addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme') || 'dark';
    if (LIGHT_THEMES.has(cur)) {
      const lastDark = localStorage.getItem('zm_last_dark_theme') || 'dark';
      applyTheme(lastDark);
    } else {
      localStorage.setItem('zm_last_dark_theme', cur);
      applyTheme('light');
    }
  });

  $('palette-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    $('palette-popover').classList.toggle('hidden');
  });

  document.querySelectorAll('[data-theme-choice]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const choice = btn.dataset.themeChoice;
      if (!LIGHT_THEMES.has(choice)) {
        localStorage.setItem('zm_last_dark_theme', choice);
      }
      applyTheme(choice);
    });
  });

  document.querySelectorAll('[data-accent]').forEach((btn) => {
    btn.addEventListener('click', () => {
      applyAccent(btn.dataset.accent);
    });
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.theme-picker-wrap')) {
      $('palette-popover').classList.add('hidden');
    }
  });

  // Sidebar mobile toggle & backdrop
  $('sidebar-toggle').addEventListener('click', () => {
    const isOpen = $('sidebar').classList.toggle('open');
    $('sidebar-backdrop').classList.toggle('hidden', !isOpen);
  });
  $('sidebar-backdrop').addEventListener('click', () => {
    $('sidebar').classList.remove('open');
    $('sidebar-backdrop').classList.add('hidden');
  });

  // Close reader modal on button, backdrop click, or Escape key
  $('reader-close-btn').addEventListener('click', closeReaderModal);
  $('reader-modal').addEventListener('click', (e) => {
    if (e.target === $('reader-modal')) closeReaderModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!$('compose-modal').classList.contains('hidden')) closeCompose();
      else if (!$('rules-modal').classList.contains('hidden')) $('rules-modal').classList.add('hidden');
      else if (!$('reader-modal').classList.contains('hidden')) closeReaderModal();
    }
  });

  // Refresh
  $('refresh-btn').addEventListener('click', async () => {
    await Promise.all([loadMessages(), loadFolders(true)]);
    showToast('Postkast värskendatud');
  });

  // Full-history Search (auto-debounced + instant on Enter)
  let searchDebounce = null;
  function triggerServerSearch() {
    clearTimeout(searchDebounce);
    const val = $('search-input').value.trim();
    state.searchInBody = $('search-in-body').checked;
    state.categoryHistorySearch = false;
    state.searchQuery = val;
    state.page = 1;
    loadMessages();
  }

  $('search-input').addEventListener('input', () => {
    const val = $('search-input').value.trim();
    $('search-clear').classList.toggle('hidden', !val);
    clearTimeout(searchDebounce);
    if (!val) {
      if (state.searchQuery) {
        state.searchQuery = '';
        state.page = 1;
        loadMessages();
      }
      return;
    }
    if (val.length >= 2) {
      // Auto-search full mailbox history after 420ms pause (longer delay if body search is checked)
      const delay = $('search-in-body').checked ? 800 : 420;
      searchDebounce = setTimeout(triggerServerSearch, delay);
    }
  });

  $('search-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      triggerServerSearch();
    }
  });

  $('search-in-body').addEventListener('change', () => {
    state.searchInBody = $('search-in-body').checked;
    if ($('search-input').value.trim()) {
      triggerServerSearch();
    }
  });

  $('search-clear').addEventListener('click', () => {
    clearTimeout(searchDebounce);
    $('search-input').value = '';
    $('search-clear').classList.add('hidden');
    if (state.searchQuery || state.categoryHistorySearch) {
      state.searchQuery = '';
      state.categoryHistorySearch = false;
      state.page = 1;
      loadMessages();
    } else {
      renderMessageList();
    }
  });

  // Quick filter pills
  $('quick-filters').querySelectorAll('.pill').forEach((pill) => {
    pill.addEventListener('click', () => {
      $('quick-filters').querySelectorAll('.pill').forEach((p) => p.classList.remove('active'));
      pill.classList.add('active');
      state.activeFilter = pill.dataset.filter;
      state.page = 1;
      loadMessages();
    });
  });

  // Select all
  $('select-all-checkbox').addEventListener('change', (e) => {
    const visible = getVisibleMessages();
    if (e.target.checked) visible.forEach((m) => state.selectedUids.add(m.uid));
    else state.selectedUids.clear();
    renderMessageList();
    updateBulkBar();
  });

  // Bulk actions
  $('bulk-bar').querySelectorAll('[data-bulk]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const uids = [...state.selectedUids];
      if (!uids.length) return;
      try {
        await api('/api/messages/bulk', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ folder: state.currentFolder, uids, action: btn.dataset.bulk })
        });
        showToast('Tegevus tehtud!');
        await loadFolders();
        await loadMessages();
      } catch (err) {
        showToast(err.message);
      }
    });
  });

  // Pagination & page size
  $('page-size-select').value = String(state.limit);
  $('page-size-select').addEventListener('change', (e) => {
    state.limit = Number(e.target.value) || 100;
    localStorage.setItem('zm_page_size', String(state.limit));
    state.page = 1;
    loadMessages();
  });
  $('prev-page-btn').addEventListener('click', () => {
    if (state.page > 1) {
      state.page--;
      loadMessages();
    }
  });
  $('next-page-btn').addEventListener('click', () => {
    if (state.page * state.limit < state.total) {
      state.page++;
      loadMessages();
    }
  });

  // Reading pane actions
  $('email-bg-toggle').addEventListener('click', () => {
    state.paperOverride = isDarkPaperActive() ? 'light' : 'dark';
    if (state.currentMessage) renderIframeContent(state.currentMessage);
  });

  $('reply-btn').addEventListener('click', () => {
    const m = state.currentMessage;
    if (!m) return;
    const from = m.from?.[0]?.address || '';
    const subj = /^re:/i.test(m.subject) ? m.subject : `Re: ${m.subject}`;
    const quote = `\n\n--- Algne kiri (${formatDateFull(m.date)}) ---\n${m.text || ''}`;
    openInlineReply({ mode: 'reply', to: from, subject: subj, body: quote, inReplyTo: m.messageId || '' });
  });

  $('forward-btn').addEventListener('click', () => {
    const m = state.currentMessage;
    if (!m) return;
    const subj = /^fwd:/i.test(m.subject) ? m.subject : `Fwd: ${m.subject}`;
    const quote = `\n\n--- Edastatud kiri ---\nSaatja: ${m.from?.[0]?.address || ''}\nTeema: ${m.subject}\n\n${m.text || ''}`;
    openInlineReply({ mode: 'forward', to: '', subject: subj, body: quote });
  });

  $('inline-reply-close').addEventListener('click', closeInlineReply);
  $('inline-cancel-btn').addEventListener('click', closeInlineReply);
  $('inline-files').addEventListener('change', () => {
    const files = [...$('inline-files').files];
    $('inline-files-label').textContent = files.length ? `${files.length} fail(i) valitud` : '';
  });

  $('inline-reply-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('inline-send-btn');
    const prevLabel = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Saadan…';

    try {
      const fd = new FormData();
      fd.append('to', $('inline-to').value.trim());
      fd.append('cc', $('inline-cc').value.trim());
      fd.append('subject', $('inline-subject').value.trim());
      fd.append('text', $('inline-body').value);
      if ($('inline-in-reply-to').value) {
        fd.append('inReplyTo', $('inline-in-reply-to').value);
      }
      for (const file of $('inline-files').files) {
        fd.append('attachments', file);
      }

      await api('/api/send', { method: 'POST', body: fd });
      closeInlineReply();
      showToast('Vastus saadetud!');
      loadFolders().catch(() => {});
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = prevLabel;
    }
  });

  $('toggle-star-btn').addEventListener('click', async () => {
    const m = state.currentMessage;
    if (!m) return;
    const next = !m.flagged;
    await api(`/api/messages/${m.uid}/flags`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folder: m.folder, flagged: next })
    });
    m.flagged = next;
    const item = state.messages.find((x) => x.uid === m.uid);
    if (item) item.flagged = next;
    renderReadingPane(m);
    renderMessageList();
  });

  $('toggle-unread-btn').addEventListener('click', async () => {
    const m = state.currentMessage;
    if (!m) return;
    await api(`/api/messages/${m.uid}/flags`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folder: m.folder, seen: false })
    });
    m.seen = false;
    const item = state.messages.find((x) => x.uid === m.uid);
    if (item && item.seen) {
      item.seen = false;
      const curFolder = state.folders.find((f) => f.path === state.currentFolder);
      if (curFolder) {
        curFolder.unseen = (curFolder.unseen || 0) + 1;
        renderFolders();
      }
    }
    renderSmartCategories();
    renderMessageList();
    showToast('Märgitud lugemata');
    closeReaderModal();
  });

  $('move-folder-select').addEventListener('change', async (e) => {
    const target = e.target.value;
    const m = state.currentMessage;
    if (!target || !m) return;
    try {
      await api('/api/messages/bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folder: m.folder, uids: [m.uid], action: 'move', targetFolder: target })
      });
      showToast(`Liigutatud kausta ${target}`);
      closeReaderModal();
      await loadFolders();
      await loadMessages();
    } catch (err) {
      showToast(err.message);
    }
    e.target.value = '';
  });

  $('delete-msg-btn').addEventListener('click', async () => {
    const m = state.currentMessage;
    if (!m) return;
    try {
      await api('/api/messages/bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folder: m.folder, uids: [m.uid], action: 'delete' })
      });
      showToast('Kiri kustutatud');
      closeReaderModal();
      await loadFolders();
      await loadMessages();
    } catch (err) {
      showToast(err.message);
    }
  });

  // Compose modal
  $('compose-btn').addEventListener('click', () => {
    $('sidebar').classList.remove('open');
    $('sidebar-backdrop').classList.add('hidden');
    openCompose();
  });
  $('mobile-compose-fab').addEventListener('click', () => openCompose());
  $('compose-close').addEventListener('click', closeCompose);
  $('compose-cancel').addEventListener('click', closeCompose);
  $('compose-files').addEventListener('change', () => {
    const files = [...$('compose-files').files];
    $('compose-files-label').textContent = files.length ? `${files.length} fail(i) valitud` : '';
  });

  $('compose-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('compose-send');
    btn.disabled = true;
    btn.textContent = 'Saadan…';

    try {
      const fd = new FormData();
      fd.append('to', $('compose-to').value.trim());
      fd.append('cc', $('compose-cc').value.trim());
      fd.append('subject', $('compose-subject').value.trim());
      fd.append('text', $('compose-body').value);
      if ($('compose-in-reply-to').value) {
        fd.append('inReplyTo', $('compose-in-reply-to').value);
      }
      for (const file of $('compose-files').files) {
        fd.append('attachments', file);
      }

      await api('/api/send', { method: 'POST', body: fd });
      closeCompose();
      showToast('Kiri saadetud!');
      loadFolders().catch(() => {});
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Saada kiri';
    }
  });

  // Smart rules modal
  $('add-rule-btn').addEventListener('click', openRulesModal);
  $('rules-close').addEventListener('click', () => $('rules-modal').classList.add('hidden'));
  $('add-rule-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = $('new-rule-name').value.trim();
    const keywords = $('new-rule-keywords').value.split(',').map((s) => s.trim()).filter(Boolean);
    const color = $('new-rule-color').value || '#4f8cff';
    if (!name || !keywords.length) return;
    state.rules.push({
      id: 'rule_' + Date.now(),
      name,
      color,
      keywords
    });
    saveSmartRules();
    $('new-rule-name').value = '';
    $('new-rule-keywords').value = '';
    renderRulesEditor();
    renderSmartCategories();
    renderMessageList();
    showToast(`Kategooria "${name}" lisatud!`);
  });
}

// --- INIT ---
async function init() {
  initTheme();
  bindEvents();
  try {
    const me = await api('/api/me');
    if (me.authenticated) {
      state.userEmail = me.email;
      state.demo = Boolean(me.demo);
      showAppView();
      await Promise.all([loadMessages(), loadFolders()]);
      return;
    }
  } catch (_) {}
  showLoginView();
}

init();
