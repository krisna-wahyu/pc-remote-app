// PC Remote — klien aplikasi untuk server API pc-remote-bot (src/app/server.js).
// Aplikasi ini hanya "chat": menampilkan pesan bot, mengirim teks / tap tombol / file. Semua logika ada di PC.
'use strict';

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

// ---------- Penyimpanan lokal (alamat server + token) ----------
const local = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* abaikan */ } },
  del: (k) => { try { localStorage.removeItem(k); } catch { /* abaikan */ } },
};

// Token tidak pernah disimpan polos: dienkripsi AES-GCM dengan kunci dari PIN (PBKDF2), disimpan sebagai "vault".
// Selama aplikasi terbuka & tidak terkunci, token hanya ada di memori.
const cfg = { server: local.get('server') || '', token: '' };
const vault = {
  key: null, // CryptoKey dari PIN (tidak bisa diekspor), ada selama sesi berjalan
  read: () => { try { return JSON.parse(local.get('vault') || 'null'); } catch { return null; } },
};
const PBKDF2_ITER = 310000;
const LOCK_AFTER_MS = 60 * 1000; // ditinggal ke background lebih dari ini → terkunci
const MAX_PIN_TRIES = 5; // salah PIN sebanyak ini → token dihapus dari HP
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function pinKey(pin, salt) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: PBKDF2_ITER, hash: 'SHA-256' }, base,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function sealToken(token, key, salt) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(token));
  local.set('vault', JSON.stringify({ v: 1, salt: b64(salt), iv: b64(iv), ct: b64(ct) }));
}
async function openVault(pin) {
  const v = vault.read();
  const key = await pinKey(pin, unb64(v.salt));
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(v.iv) }, key, unb64(v.ct)); // PIN salah → gagal
  vault.key = key;
  return new TextDecoder().decode(plain);
}
async function createVault(pin, token) {
  disableBio(); // PIN baru → PIN lama yang tersimpan untuk sidik jari tidak berlaku
  const salt = crypto.getRandomValues(new Uint8Array(16));
  vault.key = await pinKey(pin, salt);
  await sealToken(token, vault.key, salt);
  local.del('token'); // versi lama menyimpan token polos
}
// Menu di Beranda: pilihan lanjutan (sub-menu / konfirmasi) tampil sebagai panel di Beranda, bukan di chat.
//   stack   = panel yang terbuka (paling atas tampil): { title, desc, rows, msgId }
//   waiting = menunggu balasan pertama bot setelah sebuah pilihan diketuk
//   owned   = id pesan bot yang sudah diambil panel (tidak ditampilkan di chat)
const dash = { stack: [], waiting: null, owned: new Set(), anchor: null, pendingAnchor: null, lastKey: null };
const state = {
  messages: new Map(), // id → pesan
  seq: 0,
  info: null,
  tab: 'home',
  unread: 0,
  project: local.get('project') || null, // percakapan yang dibuka di tab Chat: nama project, atau null = Umum
  projects: [], // project terbuka di VS Code: [{ name, state, prompt, has }]
  unreadBy: {}, // belum dibaca per percakapan ('' = Umum)
  conn: 'wait',
  stream: null, // AbortController SSE
  lastBeat: 0,
  retry: 0,
};

// ---------- API ----------
function normalizeServer(s) {
  s = s.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  try {
    const u = new URL(s);
    if (!u.port && u.protocol === 'http:') u.port = '8787';
    return u.origin;
  } catch { return s; }
}

async function api(path, { method = 'GET', body, headers = {}, timeout = 15000, server = cfg.server, token = cfg.token } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  try {
    const res = await fetch(server + path, {
      method,
      body,
      signal: ctl.signal,
      headers: { Authorization: `Bearer ${token}`, ...(typeof body === 'string' ? { 'Content-Type': 'application/json' } : {}), ...headers },
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && token === cfg.token && cfg.token) logout('Token ditolak PC (mungkin sudah diganti). Sambungkan ulang.');
    if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status });
    return data;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('PC tidak menjawab (timeout)');
    if (e instanceof TypeError) throw new Error('PC tidak bisa dihubungi');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
const post = (path, data) => api(path, { method: 'POST', body: JSON.stringify(data || {}) });
// URL file memakai tanda tangan per file dari PC, bukan token.
const fileUrl = (f) => `${cfg.server}/api/files/${encodeURIComponent(f.id)}?sig=${encodeURIComponent(f.sig || '')}`;

// ---------- Ikon menu ----------
const ICONS = [
  [/telegram/, '<path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4z"/>'],
  [/status|pc$/, '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>'],
  [/internet|wifi/, '<path d="M5 12.6a11 11 0 0 1 14 0M1.4 9a16 16 0 0 1 21.2 0M8.5 16.1a6 6 0 0 1 7 0M12 20h.01"/>'],
  [/ai/, '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9zM19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/>'],
  [/db|database/, '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14c0 1.7 4 3 9 3s9-1.3 9-3V5"/><path d="M3 12c0 1.7 4 3 9 3s9-1.3 9-3"/>'],
  [/workspace/, '<path d="M12 2 2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"/>'],
  [/wordpress|wp/, '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>'],
  [/close/, '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="M9 9l6 6M15 9l-6 6"/>'],
  [/project|untitled/, '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'],
  [/dev/, '<path d="M16 18l6-6-6-6M8 6l-6 6 6 6"/>'],
  [/browser/, '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M7 6.5h.01M10 6.5h.01"/>'],
  [/screenshot/, '<path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/>'],
  [/shutdown|power/, '<path d="M18.4 6.6a9 9 0 1 1-12.8 0M12 2v10"/>'],
  [/restart/, '<path d="M21 12a9 9 0 1 1-3-6.7L21 8M21 3v5h-5"/>'],
];
// Ikon menurut ARTI tombol (labelnya), dipakai di dropdown: tombol dari bot sering tanpa emote dan perintahnya sama
// untuk semuanya (mis. semua menu admin WordPress = /wp_menu), jadi nama perintah saja membuat ikonnya seragam.
const LABEL_ICONS = [
  [/^[\w-]+(\.[\w-]+)+$/, '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>'], // nama situs (domain) dicek lebih dulu: "postmedia.com" bukan menu Posts
  [/dashboard|home|beranda/, '<rect x="3" y="3" width="7" height="9" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/><rect x="14" y="12" width="7" height="9" rx="1"/><rect x="3" y="16" width="7" height="5" rx="1"/>'],
  [/post|page|artikel|halaman|document|dokumen/, '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M8 13h8M8 17h6"/>'],
  [/media|library|gambar|image|foto|photo/, '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-5-5L5 21"/>'],
  [/comment|komentar/, '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>'],
  [/appearance|theme|tema|customi[sz]e|widget|menus?$/, '<path d="M12 22a10 10 0 1 1 10-10c0 2.2-1.8 3-4 3h-2a2 2 0 0 0-1.4 3.4c.5.5.4 1.4-.2 1.9A6 6 0 0 1 12 22z"/><circle cx="7.5" cy="11" r="1"/><circle cx="12" cy="7" r="1"/><circle cx="16.5" cy="11" r="1"/>'],
  [/plugin/, '<path d="M9 2v6M15 2v6M7 8h10v4a5 5 0 0 1-10 0z"/><path d="M12 17v5"/>'],
  [/user|profile|pengguna/, '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8"/>'],
  [/tool|import|export|health|editor|alat/, '<path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.4-.6-.6-2.4z"/>'],
  [/setting|pengaturan|option|opsi/, '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>'],
  [/add new|tambah|baru|new\b/, '<circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/>'],
];
const FALLBACK_ICON = '<rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/>';
const iconFor = (command, label = '') => {
  const byLabel = label && LABEL_ICONS.find(([re]) => re.test(label.trim().toLowerCase().replace(/\s*›\s*$/, '')));
  if (byLabel) return `<svg viewBox="0 0 24 24">${byLabel[1]}</svg>`;
  const name = command.replace(/^\//, '').split(/\s/)[0].toLowerCase();
  const hit = ICONS.find(([re]) => re.test(name));
  return `<svg viewBox="0 0 24 24">${hit ? hit[1] : FALLBACK_ICON}</svg>`;
};
const DANGER = /^\/(shutdown)$/;

// ---------- HTML Telegram → DOM (hanya tag yang aman) ----------
const TAGS = { B: 'b', STRONG: 'b', I: 'i', EM: 'i', U: 'u', INS: 'u', S: 's', STRIKE: 's', DEL: 's', CODE: 'code', PRE: 'pre', A: 'a', BLOCKQUOTE: 'blockquote', BR: 'br', 'TG-SPOILER': 'spoiler', SPAN: 'span' };
function richText(html) {
  const doc = new DOMParser().parseFromString(`<body>${html || ''}</body>`, 'text/html');
  const frag = document.createDocumentFragment();
  copy(doc.body, frag);
  return frag;
}
function copy(src, dst) {
  for (const n of src.childNodes) {
    if (n.nodeType === Node.TEXT_NODE) { dst.appendChild(document.createTextNode(n.nodeValue)); continue; }
    if (n.nodeType !== Node.ELEMENT_NODE) continue;
    const tag = TAGS[n.tagName];
    const spoiler = tag === 'spoiler' || (tag === 'span' && n.classList.contains('tg-spoiler'));
    if (!tag || (tag === 'span' && !spoiler)) { copy(n, dst); continue; }
    let el;
    if (spoiler) {
      el = document.createElement('span');
      el.className = 'spoiler';
      el.addEventListener('click', () => el.classList.toggle('open'));
    } else {
      el = document.createElement(tag);
    }
    if (tag === 'a') {
      const href = n.getAttribute('href') || '';
      if (/^https?:\/\//i.test(href)) { el.href = href; el.target = '_blank'; el.rel = 'noopener'; }
    }
    copy(n, el);
    dst.appendChild(el);
  }
}
const plain = (html) => (new DOMParser().parseFromString(`<body>${html || ''}</body>`, 'text/html').body.textContent || '').replace(/\s+/g, ' ').trim();

// ---------- Tampilan pesan ----------
const feed = $('#feed');
const feedView = $('#tabFeed');
const fmtTime = (t) => new Date(t).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
const dayKey = (t) => new Date(t).toDateString();
function dayLabel(t) {
  const d = new Date(t);
  const today = new Date();
  const y = new Date(); y.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return 'Hari ini';
  if (d.toDateString() === y.toDateString()) return 'Kemarin';
  return d.toLocaleDateString('id-ID', { weekday: 'long', day: 'numeric', month: 'long' });
}
const isMainMenu = (m) => m.menu && /^📋/.test(m.text || '');
// Tiap pesan milik satu percakapan: project (nama) atau Umum (tanpa field project). Hanya yang dipilih yang tampil.
const inView = (m) => (m.project || null) === state.project;
const convKey = (m) => m.project || '';

// Tombol pilihan bot ditampilkan seminimal mungkin (aplikasi bukan Telegram):
//  - menu utama (📋) tidak ditampilkan sama sekali: sudah ada di tab Beranda;
//  - tombol "Kembali / Menu" ke menu utama dibuang: tab Beranda sudah menggantikannya;
//  - tombol pilihan hanya aktif di pesan TERAKHIR. Setelah ada pesan baru, pertanyaan pendek ("📊 Pilih status:")
//    disembunyikan seluruhnya dan tombol di pesan hasil dibuang, jadi riwayat tidak menumpuk menu lama.
// Baris yang hanya berisi penanda pilihan ("✔️ …", command noop) tetap tampil sebagai riwayat.
const HIDDEN_BUTTON = new Set(['/help', '/dev_mode_exit']); // menu utama = Beranda; "keluar dev mode" = pindah chip project
const liveRows = (m) => (m.from === 'me' || m.menu ? [] : (m.rows || []).map((r) => r.filter((b) => !HIDDEN_BUTTON.has(b.command))).filter((r) => r.length));
const isActionable = (rows) => rows.some((r) => r.some((b) => b.command !== 'noop'));
const isPrompt = (m) => !m.file && plain(m.text).length <= 70;
let activeKbId = null; // id pesan terakhir yang tombolnya masih aktif
function pickActiveKb() {
  let last = null;
  for (const m of state.messages.values()) {
    if (!inView(m)) continue;
    if (isMainMenu(m) || /^⏳/.test(m.text || '')) continue; // menu utama & status "diproses" tidak dihitung
    if (!last || m.id > last.id) last = m;
  }
  return last && isActionable(liveRows(last)) ? last.id : null;
}
// Hitung ulang pesan mana yang tombolnya aktif; pesan yang berubah status digambar ulang.
function reconcileKb(skipId) {
  const prev = activeKbId;
  activeKbId = pickActiveKb();
  if (prev === activeKbId) return;
  for (const id of [prev, activeKbId]) {
    if (id == null || id === skipId) continue;
    const m = state.messages.get(id);
    const el = m && feed.querySelector(`.msg[data-id="${id}"]`);
    if (!el) continue;
    const n = buildMessage(m);
    n.classList.add('still');
    el.replaceWith(n);
  }
}

function buildMessage(m) {
  const wrap = document.createElement('div');
  wrap.className = `msg ${m.from === 'me' ? 'me' : 'bot'}`;
  if (/^⏳/.test(m.text || '')) wrap.classList.add('progress');
  wrap.dataset.id = m.id;
  if (dash.owned.has(m.id)) { wrap.hidden = true; return wrap; } // pilihannya tampil di panel Beranda

  const bubble = document.createElement('div');
  bubble.className = 'bubble';

  if (m.file) {
    const url = fileUrl(m.file);
    if (m.file.kind === 'photo' || m.file.kind === 'image') {
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.src = url;
      img.alt = m.file.name || 'foto';
      img.addEventListener('click', () => openViewer(url));
      // Gambar memanjangkan chat setelah dimuat → tetap di bawah jika pengguna memang di bawah.
      img.addEventListener('load', () => { if (atBottom && state.tab === 'feed') scrollBottom(false); });
      bubble.appendChild(img);
    } else {
      const a = document.createElement('a');
      a.className = 'doc';
      a.href = url;
      a.target = '_blank';
      a.innerHTML = `<span class="ti"><svg viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg></span>`;
      const meta = document.createElement('span');
      meta.innerHTML = '<strong></strong><small></small>';
      meta.querySelector('strong').textContent = m.file.name || 'file';
      meta.querySelector('small').textContent = `${Math.max(1, Math.round((m.file.size || 0) / 1024))} KB`;
      a.appendChild(meta);
      bubble.appendChild(a);
    }
    if (m.caption) bubble.appendChild(document.createTextNode(m.caption));
  }

  if (isMainMenu(m)) { wrap.hidden = true; return wrap; } // menu utama ada di Beranda

  // Ketikan sendiri ditampilkan apa adanya (bukan HTML); pesan bot = HTML Telegram yang disaring.
  if (m.text) bubble.appendChild(m.from === 'me' ? document.createTextNode(m.text) : richText(m.text));
  const time = document.createElement('span');
  time.className = 'time';
  time.textContent = fmtTime(m.date);
  bubble.appendChild(time);
  wrap.appendChild(bubble);

  let rows = liveRows(m);
  if (isActionable(rows) && m.id !== activeKbId) {
    if (isPrompt(m)) { wrap.hidden = true; return wrap; } // pilihan lama yang sudah lewat
    rows = rows.filter((r) => r.every((b) => b.command === 'noop')); // pesan hasil: buang tombol lamanya
  }
  if (rows.length) {
    const kb = document.createElement('div');
    kb.className = 'kb';
    const last = rows.length - 1;
    rows.forEach((row, i) => {
      const r = document.createElement('div');
      r.className = 'kb-row';
      for (const btn of row) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = btn.text;
        if (btn.command === 'noop') b.className = 'noop';
        else if (i === last && rows.length > 1 && /^\/help$|Kembali|Menu$/.test(btn.command + btn.text)) b.className = 'nav';
        b.addEventListener('click', () => tapButton(m.id, btn, kb));
        r.appendChild(b);
      }
      kb.appendChild(r);
    });
    wrap.appendChild(kb);
    wrap.classList.add('has-kb'); // lebar penuh: ukuran tombol tidak bergantung panjang label
  }
  return wrap;
}

function nearBottom() {
  return feedView.scrollHeight - feedView.scrollTop - feedView.clientHeight < 140;
}
// "Menempel di bawah" dicatat dari posisi gulir terakhir, bukan diukur saat pesan datang:
// saat smooth-scroll masih berjalan atau gambar baru dimuat, posisi sesaat bisa belum di bawah.
let atBottom = true;
let autoScrollUntil = 0; // selama smooth-scroll otomatis, posisi antara diabaikan
function scrollBottom(smooth) {
  atBottom = true;
  autoScrollUntil = smooth ? Date.now() + 800 : 0;
  feedView.scrollTo({ top: feedView.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  setToBottom(false);
}
// Tombol bulat ↓: tampil selama chat tidak di bawah; titik merah jika ada pesan baru yang belum terlihat.
function setToBottom(show, hasNew) {
  const b = $('#newPill');
  b.hidden = !show;
  if (!show) b.classList.remove('has-new');
  else if (hasNew) b.classList.add('has-new');
}
feedView.addEventListener('scroll', () => {
  const bottom = nearBottom();
  if (!bottom && Date.now() < autoScrollUntil) return;
  atBottom = bottom;
  setToBottom(!bottom);
}, { passive: true });
// Pengguna menyentuh / menggulir sendiri → hentikan anggapan "sedang auto-scroll".
for (const ev of ['touchstart', 'wheel']) feedView.addEventListener(ev, () => { autoScrollUntil = 0; }, { passive: true });

function renderAll() {
  feed.textContent = '';
  activeKbId = pickActiveKb();
  let lastDay = null;
  const list = [...state.messages.values()].filter(inView).sort((a, b) => a.id - b.id);
  for (const m of list) {
    if (dayKey(m.date) !== lastDay) {
      lastDay = dayKey(m.date);
      feed.appendChild(daySep(m.date));
    }
    const el = buildMessage(m);
    el.classList.add('still'); // memuat ulang riwayat: tanpa animasi
    feed.appendChild(el);
  }
  if (!list.length) {
    const e = document.createElement('p');
    e.className = 'empty';
    e.style.marginTop = '30vh';
    e.textContent = state.project
      ? `Belum ada percakapan di ${state.project}. Ketik prompt di bawah, dikirim ke Claude Code project ini.`
      : 'Belum ada chat. Pilih menu di Beranda.';
    feed.appendChild(e);
  }
  scrollBottom(false);
}
function daySep(t) {
  const d = document.createElement('div');
  d.className = 'day';
  d.textContent = dayLabel(t);
  return d;
}

function applyMessage(m, live) {
  const existing = feed.querySelector(`.msg[data-id="${m.id}"]`);
  if (m.deleted) {
    state.messages.delete(m.id);
    existing?.remove();
    reconcileKb();
    return;
  }
  const isNew = !state.messages.has(m.id);
  state.messages.set(m.id, m);
  if (live && isNew && dash.waiting && !m.project) dashIntercept(m); // pilihan dari Beranda: panel atau chat?
  if (!inView(m)) { // percakapan lain: tidak digambar, hanya dihitung & dikabari
    if (live && isNew && notifiable(m)) notifyOther(m);
    return;
  }
  const stick = atBottom || nearBottom();
  reconcileKb(m.id);
  const el = buildMessage(m);
  // Animasi muncul hanya untuk pesan yang benar-benar baru masuk, bukan saat pesan diedit
  // (mis. "Claude bekerja" diperbarui tiap 3 detik) atau saat riwayat dimuat ulang.
  if (!(live && isNew)) el.classList.add('still');
  if (existing) {
    existing.replaceWith(el);
  } else {
    feed.querySelector('.empty')?.remove();
    const prevIds = [...state.messages.keys()].filter((id) => id < m.id);
    const prev = prevIds.length ? state.messages.get(Math.max(...prevIds)) : null;
    if (!prev || dayKey(prev.date) !== dayKey(m.date)) feed.appendChild(daySep(m.date));
    feed.appendChild(el);
  }
  if (stick) scrollBottom(true);
  else if (isNew && state.tab === 'feed') setToBottom(true, true);
  if (search.open) refreshSearchSoon(); // pesan baru/berubah ikut dicari

  if (live && isNew && notifiable(m) && !dash.owned.has(m.id)) {
    if (state.tab !== 'feed') notifyOther(m);
    else if (navigator.vibrate) navigator.vibrate(20);
  }
}

// Pesan baru dari bot yang layak dikabari (bukan menu utama / status "diproses").
const notifiable = (m) => m.from !== 'me' && !isMainMenu(m) && !/^⏳/.test(m.text || '');
// Pesan di percakapan yang sedang tidak dilihat (project lain, atau tab lain): hitung belum dibaca + toast.
function notifyOther(m) {
  const k = convKey(m);
  state.unreadBy[k] = (state.unreadBy[k] || 0) + 1;
  updateUnread();
  renderProjectBar();
  const text = plain(m.text) || (m.file ? '📷 Foto dari PC' : 'Pesan baru');
  toast(m.project ? `${m.project}: ${text}` : text);
  if (navigator.vibrate) navigator.vibrate(20);
}

function updateUnread() {
  state.unread = Object.values(state.unreadBy).reduce((a, b) => a + b, 0);
  const b = $('#unread');
  b.textContent = state.unread > 99 ? '99+' : String(state.unread);
  b.hidden = state.unread === 0;
}

// ---------- Pilih percakapan (Umum / project yang terbuka di VS Code) ----------
const projectKey = () => state.project || '';
function renderProjectBar() {
  const bar = $('#projectBar');
  bar.textContent = '';
  const items = [{ name: null, label: 'Umum', state: 'idle' }, ...state.projects.map((p) => ({ name: p.name, label: p.name, state: p.state }))];
  for (const it of items) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `chip ${it.state}${it.name === state.project ? ' active' : ''}`;
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', it.name === state.project ? 'true' : 'false');
    b.innerHTML = '<i></i><span></span><b hidden></b>';
    b.querySelector('span').textContent = it.label;
    const n = state.unreadBy[it.name || ''] || 0;
    if (n && it.name !== state.project) { const c = b.querySelector('b'); c.hidden = false; c.textContent = n > 99 ? '99+' : String(n); }
    if (it.name === null) b.querySelector('i').remove(); // "Umum" tanpa titik status
    b.addEventListener('click', () => selectProject(it.name));
    bar.appendChild(b);
  }
  bar.querySelector('.chip.active')?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
}
function updatePlaceholder() {
  renderClearLabel();
  $('#input').placeholder = state.project ? `Prompt untuk ${state.project}…` : 'Ketik balasan…';
}
function selectProject(name) {
  state.project = name || null;
  renderClearLabel();
  if (state.project) local.set('project', state.project); else local.del('project');
  state.unreadBy[projectKey()] = 0;
  updateUnread();
  renderProjectBar();
  updatePlaceholder();
  renderAll();
}
let projectMiss = 0;
// Daftar project terbaru (dari /api/projects atau dorongan server lewat event "projects").
function applyProjects(list) {
  state.projects = list || [];
  // Project yang dipilih sudah ditutup di VS Code (dua kali berturut-turut) → kembali ke Umum.
  if (state.project && !state.projects.some((p) => p.name === state.project)) {
    if (++projectMiss >= 2) { projectMiss = 0; selectProject(null); updateHero(); return; }
  } else projectMiss = 0;
  renderProjectBar();
  updateHero(); // ringkasan "Claude bekerja di …" di Beranda ikut diperbarui
}
async function loadProjects() {
  try {
    applyProjects((await api('/api/projects', { timeout: 20000 })).projects);
  } catch { /* PC tidak terjangkau: daftar lama dibiarkan */ }
}
// Daftar project disegarkan tiap beberapa detik selama Beranda / Chat terbuka (status Claude per project berubah-ubah).
setInterval(() => {
  if (cfg.token && state.conn === 'ok' && (state.tab === 'feed' || state.tab === 'home') && document.visibilityState === 'visible') loadProjects();
}, 6000);

// ---------- Sinkronisasi ----------
async function sync() {
  const r = await api(`/api/messages?since=${state.seq}`);
  if (r.full) {
    state.messages.clear();
    for (const m of r.messages) state.messages.set(m.id, m);
    state.seq = r.seq;
    renderAll();
  } else {
    for (const m of r.messages) applyMessage(m, false);
    state.seq = Math.max(state.seq, r.seq);
  }
}

let infoTimer = null;
const refreshInfoSoon = () => { clearTimeout(infoTimer); infoTimer = setTimeout(() => loadInfo().catch(() => {}), 400); };
async function loadInfo() {
  const info = await api('/api/info');
  state.info = info;
  $('#hostName').textContent = info.host || 'PC';
  $('#heroHost').textContent = info.host || 'PC';
  $('#setHost').textContent = info.host || '—';
  renderMenu(info.menu || []);
  updatePlaceholder();
  updateHero();
}

function renderMenu(menu) {
  const grid = $('#menuGrid');
  grid.textContent = '';
  $('#menuEmpty').hidden = menu.length > 0;
  for (const item of menu) {
    const t = document.createElement('button');
    t.type = 'button';
    t.className = `tile${item.wide ? ' wide' : ''}${DANGER.test(item.command) ? ' danger' : ''}`;
    t.dataset.command = item.command;
    t.innerHTML = `<span class="ti">${iconFor(item.command)}</span><strong></strong>`;
    t.querySelector('strong').textContent = item.text;
    t.addEventListener('click', () => runCommand(item.command, item.text, t));
    grid.appendChild(t);
  }
  renderPanel(); // menu digambar ulang (mis. info diperbarui): dropdown yang terbuka dipasang lagi
}

function updateHero() {
  const h = new Date().getHours();
  $('#greeting').textContent = h < 11 ? 'Selamat pagi' : h < 15 ? 'Selamat siang' : h < 19 ? 'Selamat sore' : 'Selamat malam';
  const hero = $('.hero');
  const busy = state.projects.filter((p) => p.state === 'working' || p.state === 'waiting');
  const names = busy.map((p) => p.name).join(', ');
  hero.classList.toggle('off', state.conn !== 'ok');
  $('#heroStatus').textContent = state.conn === 'ok'
    ? (busy.length ? `Claude bekerja di ${busy.length} project: ${names}` : 'PC online dan siap menerima perintah')
    : state.conn === 'wait' ? 'Menghubungkan ke PC…' : 'PC offline atau tidak terjangkau';
}

function setConn(c) {
  state.conn = c;
  const el = $('#conn');
  el.className = `conn conn-${c}`;
  el.querySelector('span').textContent = c === 'ok' ? 'Online' : c === 'wait' ? 'Menyambung…' : 'Offline';
  $('#setConn').textContent = el.querySelector('span').textContent;
  updateHero();
}

// SSE lewat fetch (bisa memakai header Authorization). Putus → sambung lagi dengan jeda bertahap.
async function openStream() {
  state.stream?.abort();
  const ctl = new AbortController();
  state.stream = ctl;
  try {
    const res = await fetch(`${cfg.server}/api/events`, { headers: { Authorization: `Bearer ${cfg.token}` }, signal: ctl.signal });
    if (res.status === 401) { logout('Token ditolak PC. Sambungkan ulang.'); return; }
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    state.lastBeat = Date.now();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      state.lastBeat = Date.now();
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const ev = /^event: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        await onEvent(ev, data ? JSON.parse(data) : {});
      }
    }
    throw new Error('stream selesai');
  } catch (e) {
    if (ctl.signal.aborted && state.stream !== ctl) return; // diganti stream baru
    if (!cfg.token) return;
    setConn(state.retry > 0 ? 'off' : 'wait');
    const wait = Math.min(10000, 1000 * 2 ** state.retry);
    state.retry += 1;
    setTimeout(() => { if (state.stream === ctl) openStream(); }, wait);
  }
}

async function onEvent(ev, data) {
  if (ev === 'hello') {
    state.retry = 0;
    setConn('ok');
    if (data.seq !== state.seq) await sync().catch(() => {});
    loadInfo().catch(() => {});
    loadProjects();
    startWatch();
  } else if (ev === 'change') {
    state.seq = Math.max(state.seq, data.rev || 0);
    applyMessage(data, true);
    refreshInfoSoon();
  } else if (ev === 'projects') {
    applyProjects(data.projects); // status Claude per project berubah → langsung tampil (real time)
  } else if (ev === 'reset') {
    // Riwayat SATU percakapan dibersihkan (dari HP ini atau perangkat lain): buang pesannya saja.
    const project = data.project || null;
    for (const [id, m] of state.messages) if ((m.project || null) === project) state.messages.delete(id);
    state.unreadBy[project || ''] = 0;
    updateUnread();
    renderProjectBar();
    if (project === state.project) renderAll();
    state.seq = Math.max(state.seq, data.seq || 0);
  }
}

// Server mengirim ping tiap 20 detik; diam > 45 detik → sambungan dianggap mati.
setInterval(() => {
  if (cfg.token && state.conn === 'ok' && Date.now() - state.lastBeat > 45000) openStream();
}, 5000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && cfg.token) {
    loadProjects();
    if (state.conn !== 'ok' || Date.now() - state.lastBeat > 25000) { state.retry = 0; openStream(); }
    updateHero();
  }
});
window.addEventListener('online', () => { if (cfg.token) { state.retry = 0; openStream(); } });

// ---------- Aksi ----------
async function runCommand(command, label, tile) {
  tile?.classList.add('busy');
  setTimeout(() => tile?.classList.remove('busy'), 1500);
  if (state.project) selectProject(null); // menu Beranda dijalankan di chat Umum
  // Dari Beranda: tetap di Beranda dulu. Kalau balasannya berupa pilihan lanjutan → panel di Beranda; kalau hasil → tab Chat.
  if (state.tab === 'home') {
    // Ketuk tile yang dropdown-nya sedang terbuka = tutup. Tile lain = tutup yang lama, lalu buka yang baru.
    const wasOpen = dash.anchor === command && dash.stack.length > 0;
    if (dash.stack.length) resetPanel();
    if (wasOpen) return;
    dash.pendingAnchor = command;
    beginDashWait(tile);
  } else switchTab('feed');
  try {
    await post('/api/tap', { command, label });
  } catch (e) {
    endDashWait();
    toast(`❌ ${e.message}`);
  }
}

// ---------- Dropdown pilihan di Beranda ----------
// Tile yang diketuk membuka pilihan lanjutannya tepat di bawahnya (menu di bawahnya ikut bergeser).
// Dropdown bisa bertingkat (tombol kembali di header); hasilnya tetap tampil di tab Chat.
// Emote di awal teks tombol: gambar biasa (+ penyambung ZWJ / warna kulit), bendera, atau keycap (1️⃣).
const EMOJI_LEAD = /^((?:\p{Regional_Indicator}{2})|(?:[0-9#*]\uFE0F?\u20E3)|(?:\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic}|[\u{1F3FB}-\u{1F3FF}])*))\s*/u;
const DASH_WAIT_MS = 2000;     // menunggu balasan pertama bot
const DASH_PROGRESS_MS = 1500; // setelah "⏳ diproses" muncul: tunggu sebentar lagi, lalu tampilkan di chat

// Tombol yang layak tampil: bukan navigasi ("Kembali" diganti tombol kembali di dropdown) dan bukan penanda pilihan.
const panelRows = (m) => liveRows(m).map((r) => r.filter((b) => b.command !== 'noop' && !/Kembali/.test(b.text))).filter((r) => r.length);
// Pesan bot berisi pilihan (teks tidak panjang) yang datang sebagai jawaban pilihan di Beranda → milik dropdown.
const claimable = (m) => m.from !== 'me' && !m.file && panelRows(m).length > 0 && plain(m.text).length <= 400;
const dropEl = () => document.querySelector('.menu-drop');

function beginDashWait(tile) {
  endDashWait();
  tile?.classList.add('loading');
  dropEl()?.classList.add('busy');
  dash.waiting = { tile, timer: setTimeout(goChat, DASH_WAIT_MS) };
}
function endDashWait() {
  const w = dash.waiting;
  if (!w) return;
  clearTimeout(w.timer);
  w.tile?.classList.remove('loading');
  dash.waiting = null;
  dropEl()?.classList.remove('busy');
}
// Balasan pertama bot setelah pilihan di Beranda diketuk.
function dashIntercept(m) {
  if (m.from === 'me') return;
  if (/^⏳/.test(m.text || '')) { // sedang diproses: beri waktu sebentar, kalau tidak ada pilihan lanjutan → chat
    clearTimeout(dash.waiting.timer);
    dash.waiting.timer = setTimeout(goChat, DASH_PROGRESS_MS);
    return;
  }
  if (claimable(m)) {
    dash.owned.add(m.id);
    endDashWait();
    openPanel(m);
    return;
  }
  goChat(); // hasil biasa → tab Chat
}
// Pilihan sudah dipakai dan hasilnya tampil di chat → dropdown ditutup (kembali ke Beranda = menu rapi seperti awal).
function goChat() {
  endDashWait();
  resetPanel();
  if (state.tab === 'home') switchTab('feed');
}
function openPanel(m) {
  if (!dash.stack.length) dash.anchor = dash.pendingAnchor; // tingkat pertama: menempel di tile yang diketuk
  const doc = new DOMParser().parseFromString(`<body>${m.text || ''}</body>`, 'text/html');
  const lines = (doc.body.textContent || '').split('\n').map((l) => l.trim()).filter(Boolean);
  dash.stack.push({
    title: (lines[0] || 'Pilih').replace(/[:：]\s*$/, ''),
    desc: lines.slice(1).join('\n'),
    rows: panelRows(m),
    msgId: m.id,
  });
  renderPanel();
}
function renderPanel() {
  // Posisi tile hanya bisa diukur saat Beranda terlihat. Disembunyikan (mis. sedang di tab Chat) → semua offsetTop = 0,
  // semua tile dianggap satu baris dan dropdown masuk paling bawah. Digambar nanti saat Beranda dibuka lagi.
  if ($('#tabHome').hidden) return;
  const grid = $('#menuGrid');
  const top = dash.stack[dash.stack.length - 1];
  const existing = grid.querySelector('.menu-drop');
  // Sama dengan yang sudah tampil → biarkan (digambar ulang hanya membuat animasi mulai lagi = berkedip).
  const key = top ? `${dash.anchor}|${dash.stack.length}|${top.title}|${top.rows.map((r) => r.map((b) => b.command).join(',')).join(';')}` : null;
  if (existing && key && existing.dataset.key === key) return;
  existing?.remove();
  grid.querySelectorAll('.tile.open').forEach((t) => t.classList.remove('open'));
  if (!top) { dash.anchor = null; dash.lastKey = null; return; }
  const tiles = [...grid.querySelectorAll(':scope > .tile')];
  const anchor = tiles.find((t) => t.dataset.command === dash.anchor);
  if (!anchor) return; // menu belum termuat: digambar lagi setelah renderMenu
  anchor.classList.add('open');
  // Sisipkan setelah baris yang berisi tile itu (grid 2 kolom: tile di sebelahnya ikut satu baris).
  const row = tiles.filter((t) => t.offsetTop === anchor.offsetTop);

  const drop = document.createElement('div');
  // Isi yang sama digambar ulang (mis. menu dimuat ulang) → tanpa animasi & tanpa menggulir lagi.
  const again = dash.lastKey === key;
  drop.className = `menu-drop${again ? ' still' : ''}`;
  drop.dataset.key = key;
  dash.lastKey = key;
  const head = document.createElement('div');
  head.className = 'drop-head';
  if (dash.stack.length > 1) {
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'drop-back';
    back.setAttribute('aria-label', 'Kembali');
    back.innerHTML = '<svg viewBox="0 0 24 24"><path d="m15 18-6-6 6-6"/></svg>';
    back.addEventListener('click', () => { endDashWait(); dashPop(); });
    head.appendChild(back);
  }
  const text = document.createElement('div');
  text.className = 'drop-title';
  text.innerHTML = '<strong></strong><small hidden></small>';
  text.querySelector('strong').textContent = top.title;
  if (top.desc) { const d = text.querySelector('small'); d.hidden = false; d.textContent = top.desc; }
  head.appendChild(text);
  drop.appendChild(head);

  const opts = document.createElement('div');
  opts.className = 'drop-grid';
  for (const r of top.rows) {
    for (const btn of r) {
      const lead = EMOJI_LEAD.exec(btn.text);
      const t = document.createElement('button');
      t.type = 'button';
      t.className = `tile mini${r.length === 1 ? ' wide' : ''}${DANGER.test(btn.command) ? ' danger' : ''}`;
      t.innerHTML = lead ? '<span class="ti emoji"></span><strong></strong>' : `<span class="ti">${iconFor(btn.command, btn.text)}</span><strong></strong>`;
      if (lead) t.querySelector('.ti').textContent = lead[1];
      t.querySelector('strong').textContent = lead ? btn.text.slice(lead[0].length) : btn.text;
      t.addEventListener('click', () => panelTap(top, btn, t));
      opts.appendChild(t);
    }
  }
  drop.appendChild(opts);
  row[row.length - 1].after(drop);
  if (!again) requestAnimationFrame(() => drop.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
}
async function panelTap(entry, btn, tile) {
  beginDashWait(tile);
  const messageId = entry.msgId; // pesan pilihan hanya bisa "dipakai" sekali oleh bot (diganti status lalu dihapus)
  entry.msgId = null;
  try {
    await post('/api/tap', { messageId: messageId || undefined, command: btn.command, label: btn.text, project: null });
  } catch (e) {
    endDashWait();
    toast(`❌ ${e.message}`);
  }
}
function dashPop() { dash.stack.pop(); renderPanel(); }
function resetPanel() { dash.stack = []; renderPanel(); }

async function tapButton(messageId, btn, kb) {
  if (btn.command === 'noop') return;
  if (btn.command === '/help') { switchTab('home'); return; }
  kb.classList.add('busy');
  setTimeout(() => kb.classList.remove('busy'), 6000);
  if (String(btn.command || '').startsWith('/dev_')) startClaudeMonitor(btn.text); // pilihan/izin/jawaban ke Claude
  try {
    await post('/api/tap', { messageId, command: btn.command, label: btn.text, project: state.messages.get(messageId)?.project || null });
  } catch (e) {
    kb.classList.remove('busy');
    toast(`❌ ${e.message}`);
  }
}

// ---------- Notifikasi Claude saat aplikasi ditinggal (ClaudeMonitorService) ----------
// Dimulai saat prompt/aksi dikirim di dev mode; layanan native memantau sendiri dan berhenti saat sesi selesai.
const claudeMonitor = (() => {
  try { return window.pcNative ? window.pcNative('ClaudeMonitor') : null; } catch { return null; }
})();
function startClaudeMonitor(prompt) {
  const project = state.project;
  if (!claudeMonitor || !project || !cfg.token) return;
  Promise.resolve(claudeMonitor.call('start', {
    server: cfg.server, token: cfg.token, since: state.seq,
    project, prompt: String(prompt || '').slice(0, 300),
  })).catch(() => {});
}
// Notifikasi diketuk → buka tab Chat (setelah PIN jika aplikasi terkunci), langsung di chip project-nya.
// Dipanggil MainActivity.java.
window.pcOpenChat = function (project) {
  if (project) { state.pendingProject = project; if (!$('#main').hidden) selectProject(project); }
  if (!$('#main').hidden) switchTab('feed');
  else state.pendingChat = true;
};

// Pemantau project (layanan Android): mengabari satu kalimat "<project> sudah selesai, silakan di-review" saat Claude
// selesai di project yang TIDAK dikerjakan lewat aplikasi. Hanya aktif kalau sakelar di Pengaturan menyala (bawaan: ya).
const watchEnabled = () => local.get('watchDone') !== '0';
let watching = false;
function startWatch() {
  if (!claudeMonitor || !cfg.token || !watchEnabled() || watching) return;
  watching = true;
  Promise.resolve(claudeMonitor.call('watch', { server: cfg.server, token: cfg.token, since: state.seq }))
    .catch(() => { watching = false; });
}
function stopWatch() {
  watching = false;
  if (claudeMonitor) Promise.resolve(claudeMonitor.call('stop')).catch(() => {});
}
$('#watchToggle').checked = watchEnabled();
$('#watchToggle').addEventListener('change', (e) => {
  if (e.target.checked) { local.del('watchDone'); startWatch(); } else { local.set('watchDone', '0'); stopWatch(); }
});

// Tombol kirim tidak boleh merebut fokus dari kotak ketik: kalau fokus pindah, keyboard HP menutup,
// tata letak bergeser di tengah sentuhan dan klik pertama hilang (harus tekan kirim dua kali).
// Dengan ini keyboard tetap terbuka dan pesan terkirim di sentuhan pertama.
$('#sendBtn').addEventListener('pointerdown', (e) => e.preventDefault());
$('#sendBtn').addEventListener('mousedown', (e) => e.preventDefault());

$('#composer').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('#input');
  const text = input.value.trim();
  if (!text) return;
  const btn = $('#sendBtn');
  btn.disabled = true;
  startClaudeMonitor(text);
  try {
    await post('/api/send', { text, project: state.project });
    input.value = '';
    autosize();
    scrollBottom(true);
  } catch (err) {
    toast(`❌ ${err.message}`);
  } finally {
    btn.disabled = false;
  }
});

const input = $('#input');
function autosize() {
  input.style.height = 'auto';
  input.style.height = `${Math.min(160, input.scrollHeight)}px`;
}
input.addEventListener('input', autosize);
input.addEventListener('focus', () => { $('#main').classList.add('typing'); setTimeout(() => scrollBottom(true), 250); });
input.addEventListener('blur', () => $('#main').classList.remove('typing'));
// Enter di keyboard HP = baris baru (kirim lewat tombol merah).
// Keyboard fisik: Ctrl/Cmd + Enter = kirim, Enter / Shift + Enter = baris baru.
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    $('#composer').requestSubmit();
  }
});
// Keyboard muncul/hilang → tinggi layar berubah; tetap di pesan terbawah jika sebelumnya di bawah.
window.addEventListener('resize', () => {
  if (state.tab === 'feed' && atBottom) requestAnimationFrame(() => scrollBottom(false));
});

$('#fileInput').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  const caption = input.value.trim();
  toast(`⬆️ Mengirim ${file.name}…`);
  startClaudeMonitor(caption || `📎 ${file.name}`);
  try {
    await api('/api/upload', {
      method: 'POST',
      body: file,
      timeout: 120000,
      headers: { 'X-File-Name': encodeURIComponent(file.name || 'foto.jpg'), 'X-Caption': encodeURIComponent(caption), 'X-Project': encodeURIComponent(state.project || ''), 'Content-Type': 'application/octet-stream' },
    });
    input.value = '';
    autosize();
  } catch (err) {
    toast(`❌ ${err.message}`);
  }
});

$('#newPill').addEventListener('click', () => scrollBottom(true));

// ---------- Navigasi (tab, sheet, viewer) + tombol Back Android ----------
// Lapisan yang terbuka dicatat di history → tombol Back menutupnya satu per satu.
const layers = [];
function pushLayer(name) { layers.push(name); history.pushState({ layer: name }, ''); }
function closeTop() { if (layers.length) history.back(); }
window.addEventListener('popstate', () => {
  const top = layers.pop();
  if (top === 'viewer') closeViewerNow();
  else if (top === 'sheet') $('#sheet').hidden = true;
  else if (top === 'msgmenu') closeMsgMenuNow();
  else if (top === 'rdsheet') $('#rdSheet').hidden = true;
  else if (top === 'tab' || top === 'feed') showTab('home'); // Chat / Remote → kembali ke Beranda
});

// ---------- Cari di Aktivitas ----------
// Kata yang cocok dibungkus <mark class="hl"> di dalam bubble; ▲ = hasil lebih lama, ▼ = lebih baru.
// Tidak dicatat di history: Back menutupnya lewat pcHandleBack.
const search = { open: false, hits: [], idx: -1, timer: null };
const searchInput = $('#searchInput');

function clearHighlights() {
  feed.querySelectorAll('mark.hl').forEach((mk) => {
    const parent = mk.parentNode;
    mk.replaceWith(document.createTextNode(mk.textContent));
    parent.normalize();
  });
}
function highlightIn(bubble, re) {
  const walker = document.createTreeWalker(bubble, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement.closest('.time, button, mark') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const node of nodes) {
    const text = node.nodeValue;
    re.lastIndex = 0;
    if (!re.test(text)) continue;
    re.lastIndex = 0;
    const frag = document.createDocumentFragment();
    let last = 0;
    let match;
    while ((match = re.exec(text))) {
      if (match.index > last) frag.appendChild(document.createTextNode(text.slice(last, match.index)));
      const mk = document.createElement('mark');
      mk.className = 'hl';
      mk.textContent = match[0];
      frag.appendChild(mk);
      last = match.index + match[0].length;
    }
    if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
    node.replaceWith(frag);
  }
}
function runSearch({ keep = false } = {}) {
  const prevIdx = search.idx;
  const prevCount = search.hits.length;
  clearHighlights();
  const q = searchInput.value.trim();
  search.hits = [];
  if (q) {
    const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
    feed.querySelectorAll('.msg .bubble').forEach((b) => highlightIn(b, re));
    search.hits = [...feed.querySelectorAll('mark.hl')];
  }
  // Mulai dari hasil terbaru (paling bawah); saat menyegarkan, pertahankan posisi yang sedang dilihat.
  if (!search.hits.length) search.idx = -1;
  else if (keep && prevIdx >= 0 && prevCount) search.idx = Math.min(prevIdx, search.hits.length - 1);
  else search.idx = search.hits.length - 1;
  showHit(!keep);
}
function showHit(scroll) {
  search.hits.forEach((mk, i) => mk.classList.toggle('current', i === search.idx));
  const n = search.hits.length;
  const q = searchInput.value.trim();
  $('#searchCount').textContent = !q ? '' : n ? `${search.idx + 1}/${n}` : 'Tidak ada';
  $('#searchPrev').disabled = search.idx <= 0;
  $('#searchNext').disabled = search.idx < 0 || search.idx >= n - 1;
  if (scroll && search.idx >= 0) search.hits[search.idx].scrollIntoView({ block: 'center', behavior: 'smooth' });
}
function stepSearch(delta) {
  if (!search.hits.length) return;
  search.idx = Math.min(search.hits.length - 1, Math.max(0, search.idx + delta));
  showHit(true);
}
function refreshSearchSoon() {
  clearTimeout(search.timer);
  search.timer = setTimeout(() => runSearch({ keep: true }), 250);
}
function openSearch() {
  if (search.open) { searchInput.focus(); return; }
  search.open = true;
  $('#searchBar').hidden = false;
  searchInput.value = '';
  showHit(false);
  searchInput.focus();
}
function closeSearch() {
  if (!search.open) return;
  search.open = false;
  clearTimeout(search.timer);
  clearHighlights();
  search.hits = [];
  search.idx = -1;
  searchInput.blur();
  $('#searchBar').hidden = true;
}
$('#openSearch').addEventListener('click', openSearch);
$('#searchClose').addEventListener('click', closeSearch);
$('#searchPrev').addEventListener('click', () => stepSearch(-1));
$('#searchNext').addEventListener('click', () => stepSearch(1));
searchInput.addEventListener('input', () => {
  clearTimeout(search.timer);
  search.timer = setTimeout(() => runSearch(), 200);
});
// Enter / tombol cari di keyboard = hasil berikutnya yang lebih lama (seperti Telegram).
$('#searchBar').addEventListener('submit', (e) => {
  e.preventDefault();
  clearTimeout(search.timer);
  if (!search.hits.length) runSearch();
  else stepSearch(-1);
});

// ---------- Tekan lama pesan → menu Salin (seperti Telegram) ----------
const LONG_PRESS_MS = 450;
const msgMenu = $('#msgMenu');
const press = { timer: null, x: 0, y: 0, bubble: null, firedAt: 0 };
let menuTarget = null; // { bubble, m }

// Teks pesan untuk disalin: baris baru dipertahankan; tanpa jam & tombol.
function messageText(m) {
  const parts = [];
  if (m.caption) parts.push(m.caption);
  if (m.text) {
    if (m.from === 'me') parts.push(m.text);
    else {
      const doc = new DOMParser().parseFromString(`<body>${m.text}</body>`, 'text/html');
      doc.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
      parts.push(doc.body.textContent || '');
    }
  }
  return parts.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
function messageCode(bubble) {
  return [...bubble.querySelectorAll('pre')].map((p) => p.textContent.replace(/\n+$/, '')).join('\n\n');
}

async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* coba cara lama */ }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  ta.remove();
  return ok;
}

function openMsgMenu(bubble) {
  const id = Number(bubble.closest('.msg')?.dataset.id);
  const m = state.messages.get(id);
  if (!m || !msgMenu.hidden) return;
  const text = messageText(m);
  const code = messageCode(bubble);
  if (!text && !code) return; // mis. foto tanpa keterangan: tidak ada yang bisa disalin
  menuTarget = { bubble, text, code };
  msgMenu.querySelector('[data-action="copy"]').hidden = !text;
  msgMenu.querySelector('[data-action="copy-code"]').hidden = !code;
  bubble.classList.add('selected');
  msgMenu.hidden = false;

  // Posisikan menu di bawah pesan (atau di atasnya jika tidak muat), tidak keluar layar.
  const panel = msgMenu.querySelector('.msg-menu-panel');
  const r = bubble.getBoundingClientRect();
  const pw = panel.offsetWidth;
  const ph = panel.offsetHeight;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const left = Math.min(Math.max(12, bubble.closest('.me') ? r.right - pw : r.left), vw - pw - 12);
  let top = r.bottom + 8;
  if (top + ph > vh - 12) top = r.top - ph - 8;
  top = Math.min(Math.max(12, top), vh - ph - 12);
  panel.style.left = `${left}px`;
  panel.style.top = `${top}px`;
  if (navigator.vibrate) navigator.vibrate(15);
  pushLayer('msgmenu');
}
function closeMsgMenuNow() {
  msgMenu.hidden = true;
  menuTarget?.bubble.classList.remove('selected');
  menuTarget = null;
}

function cancelPress() {
  clearTimeout(press.timer);
  press.timer = null;
  press.bubble = null;
}
feed.addEventListener('pointerdown', (e) => {
  const bubble = e.target.closest('.bubble');
  if (!bubble || e.target.closest('button, a')) return;
  cancelPress();
  press.bubble = bubble;
  press.x = e.clientX;
  press.y = e.clientY;
  press.timer = setTimeout(() => {
    const b = press.bubble;
    cancelPress();
    press.firedAt = Date.now();
    if (b) openMsgMenu(b);
  }, LONG_PRESS_MS);
});
feed.addEventListener('pointermove', (e) => {
  if (press.timer && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 10) cancelPress();
});
for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) feed.addEventListener(ev, cancelPress);
feedView.addEventListener('scroll', cancelPress, { passive: true });
// Menu konteks bawaan (tekan lama Android / klik kanan) diganti menu kita.
feed.addEventListener('contextmenu', (e) => {
  const bubble = e.target.closest('.bubble');
  if (!bubble) return;
  e.preventDefault();
  if (Date.now() - press.firedAt > 600) { cancelPress(); openMsgMenu(bubble); }
});
// Klik yang menyusul tekan-lama (mis. pada foto) tidak boleh membuka foto.
feed.addEventListener('click', (e) => {
  if (Date.now() - press.firedAt < 600) { e.stopPropagation(); e.preventDefault(); }
}, true);

msgMenu.querySelector('.msg-menu-backdrop').addEventListener('click', closeTop);
msgMenu.querySelectorAll('[data-action]').forEach((btn) => btn.addEventListener('click', async () => {
  if (!menuTarget) return;
  const text = btn.dataset.action === 'copy-code' ? menuTarget.code : menuTarget.text;
  const ok = await copyText(text);
  closeTop();
  toast(ok ? (btn.dataset.action === 'copy-code' ? '📋 Kode disalin' : '📋 Teks disalin') : '❌ Gagal menyalin');
}));

// Dipanggil MainActivity.java saat tombol Back Android ditekan (seperti navigate(-1)).
// true  → ada lapisan yang ditutup, aplikasi tetap terbuka;
// false → tidak ada yang bisa ditutup, Android menjalankan Back bawaan (keluar ke layar utama HP).
window.pcHandleBack = function () {
  if (!$('#lock').hidden && pin.mode === 'bio') { cancelBioSetup(); return true; }
  if ($('#main').hidden) return false;
  if (state.tab === 'home' && !layers.length && dash.stack.length) { endDashWait(); dashPop(); return true; } // panel Beranda: satu tingkat naik
  const top = layers[layers.length - 1];
  if (top && top !== 'tab') { closeTop(); return true; } // foto, Pengaturan, menu Salin, pengaturan remote
  if (window.pcRemote && window.pcRemote.handleBack()) return true; // keluar layar penuh / tutup keyboard remote
  if (search.open) { closeSearch(); return true; }
  if (layers.length) { closeTop(); return true; }
  if (state.tab !== 'home') { showTab('home'); return true; } // mis. setelah buka kunci, catatan lapisan kosong
  return false;
};

// Baris pilihan percakapan hanya di tab Chat.
function renderDevBanner() {
  $('#projectBar').hidden = state.tab !== 'feed';
}

function showTab(tab) {
  state.tab = tab;
  $('#tabHome').hidden = tab !== 'home';
  $('#tabFeed').hidden = tab !== 'feed';
  $('#tabRemote').hidden = tab !== 'remote';
  $('#composer').hidden = tab !== 'feed';
  $('#openSearch').hidden = tab !== 'feed';
  renderDevBanner();
  if (tab !== 'feed' && search.open) closeSearch();
  $$('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  if (window.pcRemote) window.pcRemote.onTab(tab); // mulai / hentikan gambar layar PC
  if (tab === 'home') { loadProjects(); renderPanel(); }
  if (tab === 'feed') {
    state.unreadBy[projectKey()] = 0;
    updateUnread();
    renderProjectBar();
    loadProjects();
    requestAnimationFrame(() => scrollBottom(false));
  }
}
// Chat & Remote = satu entri history "tab": Back dari keduanya kembali ke Beranda,
// pindah Chat ↔ Remote tidak menumpuk history.
function switchTab(tab) {
  if (tab === state.tab) return;
  if (tab === 'home') {
    if (layers.includes('tab')) closeTop(); else showTab('home');
    return;
  }
  if (state.tab === 'home' && !layers.includes('tab')) pushLayer('tab');
  showTab(tab);
}
$$('.tab').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));

$('#openSettings').addEventListener('click', () => {
  $('#sheet').hidden = false;
  pushLayer('sheet');
  // Info versi di Pengaturan selalu cukup baru (tanpa toast: kartunya sendiri yang menampilkan hasilnya).
  checkUpdateIfOlder(UPDATE_SETTINGS_RECHECK_MS, { silent: true });
});
$$('#sheet [data-close]').forEach((el) => el.addEventListener('click', closeTop));
// ---------- Penampil foto: cubit dua jari, ketuk-ganda, geser ----------
// Zoom bawaan WebView dimatikan (Capacitor zoomEnabled=false + viewport user-scalable=no),
// jadi zoom foto dibuat sendiri dengan transform CSS.
const viewerEl = $('#viewer');
const viewerImg = $('#viewerImg');
const zoom = { s: 1, x: 0, y: 0, pts: new Map(), pinch: null, pan: null, moved: false, downAt: 0, lastTap: null };
const ZOOM_MAX = 5;
const ZOOM_DOUBLE = 2.5;

function applyZoom(animate) {
  viewerImg.style.transition = animate ? 'transform .22s ease' : 'none';
  viewerImg.style.transform = `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.s})`;
}
function clampZoom() {
  const maxX = Math.max(0, (viewerImg.offsetWidth * zoom.s - viewerEl.clientWidth) / 2);
  const maxY = Math.max(0, (viewerImg.offsetHeight * zoom.s - viewerEl.clientHeight) / 2);
  zoom.x = Math.min(maxX, Math.max(-maxX, zoom.x));
  zoom.y = Math.min(maxY, Math.max(-maxY, zoom.y));
}
function resetZoom(animate) { zoom.s = 1; zoom.x = 0; zoom.y = 0; applyZoom(animate); }
// Ubah skala dengan titik (px, py) di layar tetap di bawah jari.
function zoomAt(newScale, px, py, base = zoom) {
  const s = Math.min(ZOOM_MAX, Math.max(1, newScale));
  const r = viewerEl.getBoundingClientRect();
  const fx = px - (r.left + r.width / 2);
  const fy = py - (r.top + r.height / 2);
  zoom.x = fx - (fx - base.x) * (s / base.s);
  zoom.y = fy - (fy - base.y) * (s / base.s);
  zoom.s = s;
  clampZoom();
}
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

viewerEl.addEventListener('pointerdown', (e) => {
  if (e.target.closest('.viewer-close')) return;
  viewerEl.setPointerCapture(e.pointerId);
  zoom.pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (zoom.pts.size === 1) {
    zoom.moved = false;
    zoom.downAt = Date.now();
    zoom.downOnImg = e.target === viewerImg; // target pointerup selalu viewerEl karena pointer capture
    zoom.pan = { px: e.clientX, py: e.clientY, x: zoom.x, y: zoom.y };
  } else if (zoom.pts.size === 2) {
    const [a, b] = [...zoom.pts.values()];
    zoom.pinch = { d: dist(a, b), m: mid(a, b), s: zoom.s, x: zoom.x, y: zoom.y };
    zoom.pan = null;
    zoom.moved = true;
  }
});
viewerEl.addEventListener('pointermove', (e) => {
  if (!zoom.pts.has(e.pointerId)) return;
  zoom.pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (zoom.pinch && zoom.pts.size >= 2) {
    const [a, b] = [...zoom.pts.values()];
    const m = mid(a, b);
    // Skala mengikuti jarak jari; pergeseran titik tengah ikut menggeser gambar.
    zoomAt(zoom.pinch.s * (dist(a, b) / zoom.pinch.d), zoom.pinch.m.x, zoom.pinch.m.y, zoom.pinch);
    zoom.x += m.x - zoom.pinch.m.x;
    zoom.y += m.y - zoom.pinch.m.y;
    clampZoom();
    applyZoom(false);
  } else if (zoom.pan) {
    const dx = e.clientX - zoom.pan.px;
    const dy = e.clientY - zoom.pan.py;
    if (Math.hypot(dx, dy) > 8) zoom.moved = true;
    if (zoom.s > 1) {
      zoom.x = zoom.pan.x + dx;
      zoom.y = zoom.pan.y + dy;
      clampZoom();
      applyZoom(false);
    }
  }
});
function endPointer(e) {
  if (!zoom.pts.has(e.pointerId)) return;
  zoom.pts.delete(e.pointerId);
  if (zoom.pinch && zoom.pts.size < 2) {
    zoom.pinch = null;
    if (zoom.s < 1.05) resetZoom(true);
    // Satu jari masih menempel → lanjut geser dari posisi sekarang.
    const rest = [...zoom.pts.values()][0];
    zoom.pan = rest ? { px: rest.x, py: rest.y, x: zoom.x, y: zoom.y } : null;
    return;
  }
  if (zoom.pts.size || e.type === 'pointercancel') return;
  zoom.pan = null;
  const isTap = !zoom.moved && Date.now() - zoom.downAt < 300;
  if (!isTap) return;
  const now = Date.now();
  const last = zoom.lastTap;
  if (last && now - last.t < 320 && Math.hypot(e.clientX - last.x, e.clientY - last.y) < 40) {
    // Ketuk-ganda: perbesar di titik ketukan, atau kembali ke ukuran awal.
    zoom.lastTap = null;
    if (zoom.s > 1) resetZoom(true);
    else { zoomAt(ZOOM_DOUBLE, e.clientX, e.clientY); applyZoom(true); }
    return;
  }
  zoom.lastTap = { t: now, x: e.clientX, y: e.clientY };
  // Ketukan tunggal di luar gambar (saat tidak diperbesar) menutup penampil.
  if (!zoom.downOnImg && zoom.s === 1) closeTop();
}
viewerEl.addEventListener('pointerup', endPointer);
viewerEl.addEventListener('pointercancel', endPointer);
$('#viewer .viewer-close').addEventListener('click', closeTop);

function openViewer(url) {
  resetZoom(false);
  zoom.pts.clear();
  zoom.pinch = null;
  zoom.pan = null;
  zoom.lastTap = null;
  viewerImg.src = url;
  viewerEl.hidden = false;
  pushLayer('viewer');
}
function closeViewerNow() {
  viewerEl.hidden = true;
  resetZoom(false);
  zoom.pts.clear();
}

// Cache WebView di HP (foto/file yang pernah dimuat) + APK update lama. Data aplikasi tidak disentuh.
let cacheClearing = null;
function clearPhoneCache() {
  if (cacheClearing) return cacheClearing; // event 'reset' & tombol bisa datang bersamaan
  let p = null;
  try { p = window.pcNative ? window.pcNative('AppCache') : null; } catch { p = null; }
  if (!p) return Promise.resolve(null);
  cacheClearing = Promise.resolve(p.call('clear'))
    .catch(() => null)
    .finally(() => setTimeout(() => { cacheClearing = null; }, 1500));
  return cacheClearing;
}
const fmtBytes = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

// Hanya percakapan yang sedang dibuka di tab Chat (Umum atau satu project); percakapan lain tidak disentuh.
const chatName = () => (state.project ? state.project : 'Umum');
function renderClearLabel() { $('#clearHistory').textContent = `Bersihkan riwayat chat: ${chatName()}`; }
$('#clearHistory').addEventListener('click', async () => {
  const name = chatName();
  if (!confirm(`Hapus riwayat chat "${name}"? Pesan & foto percakapan ini di PC ikut dihapus. Chat lain tidak terpengaruh.`)) return;
  try {
    await post('/api/clear', { project: state.project });
    toast(`🧹 Riwayat chat ${name} dibersihkan`);
    closeTop();
  } catch (e) {
    toast(`❌ ${e.message}`);
  }
});
$('#disconnect').addEventListener('click', () => { if (confirm('Putuskan dari PC ini?')) logout(); });

let toastTimer = null;
function toast(text) {
  const t = $('#toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2800);
}

// ---------- Tema (lihat theme.js) ----------
function renderThemePicker() {
  const pref = window.pcTheme ? window.pcTheme.get() : 'auto';
  $$('#themePicker button').forEach((b) => {
    const on = b.dataset.themePref === pref;
    b.classList.toggle('active', on);
    b.setAttribute('aria-checked', String(on));
  });
}
$$('#themePicker button').forEach((b) => b.addEventListener('click', () => {
  window.pcTheme?.set(b.dataset.themePref);
  renderThemePicker();
}));
try { renderThemePicker(); } catch (e) { console.error(e); }

// ---------- Update aplikasi (GitHub Releases) ----------
// APK dibangun GitHub Actions dan dirilis sebagai vX.Y.N; plugin native AppUpdate mengunduh & membuka installer.
const UPDATE_REPO = 'krisna-wahyu/pc-remote-app';
// Batas API GitHub tanpa login: 60 cek / jam per alamat → cek otomatis tiap 1 jam, saat Pengaturan dibuka tiap 10 menit,
// dan SELALU cek ulang tepat sebelum mengunduh (supaya tidak mengunduh versi lama yang tersimpan).
const UPDATE_CHECK_EVERY_MS = 60 * 60 * 1000;
const UPDATE_SETTINGS_RECHECK_MS = 10 * 60 * 1000;
const AppUpdate = (() => {
  let p = null;
  try { p = window.pcNative ? window.pcNative('AppUpdate') : null; } catch { p = null; }
  if (!p) return null;
  return {
    getInfo: () => p.call('getInfo'),
    canInstall: () => p.call('canInstall'),
    openInstallSettings: () => p.call('openInstallSettings'),
    downloadAndInstall: (opts) => p.call('downloadAndInstall', opts),
    addListener: (event, cb) => p.addListener(event, cb),
  };
})();
const upd = { current: '', latest: null, checking: false, installing: false, error: '' };

function cmpVersion(a, b) {
  const pa = String(a).replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}
const hasUpdate = () => !!(upd.latest && upd.current && cmpVersion(upd.latest.version, upd.current) > 0);

function renderUpdate(percent) {
  const avail = hasUpdate();
  $('#appVersion').textContent = upd.current ? `v${upd.current}` : (AppUpdate ? '—' : 'versi web');
  $('#updateBadge').hidden = !avail;
  $('#updateDot').hidden = !avail;
  $('#updateCard').classList.toggle('has-update', avail);
  const btn = $('#updateBtn');
  const text = $('#updateText');
  const bar = $('#updateProgress');
  btn.classList.toggle('btn-primary', avail);
  btn.disabled = upd.checking || upd.installing || !AppUpdate;
  bar.hidden = !upd.installing;
  if (upd.installing) {
    $('#updateBar').style.width = `${percent || 0}%`;
    text.textContent = percent >= 100 ? 'Membuka installer…' : `Mengunduh v${upd.latest.version}… ${percent || 0}%`;
    btn.textContent = 'Mengunduh…';
  } else if (upd.checking) {
    text.textContent = 'Mengecek versi terbaru…';
    btn.textContent = 'Mengecek…';
  } else if (!AppUpdate) {
    text.textContent = 'Update hanya tersedia di aplikasi Android.';
    btn.textContent = 'Cek update';
  } else if (upd.error) {
    text.textContent = upd.error;
    btn.textContent = avail ? `Update sekarang (v${upd.latest.version})` : 'Cek update';
  } else if (avail) {
    const date = upd.latest.date ? ` · ${new Date(upd.latest.date).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' })}` : '';
    text.textContent = `Versi baru v${upd.latest.version} tersedia${date}.`;
    btn.textContent = `Update sekarang (v${upd.latest.version})`;
  } else if (upd.latest) {
    text.textContent = 'Aplikasi sudah versi terbaru.';
    btn.textContent = 'Cek update';
  } else {
    text.textContent = 'Belum dicek.';
    btn.textContent = 'Cek update';
  }
}

// manual: tombol "Cek update" (beri tahu kalau sudah terbaru); silent: tanpa toast sama sekali.
// Mengembalikan true kalau berhasil mengambil info rilis terbaru dari GitHub.
async function checkUpdate({ manual = false, silent = false } = {}) {
  if (!AppUpdate || upd.installing) return false;
  if (upd.checking) { // pengecekan lain sedang jalan → tunggu hasilnya
    for (let i = 0; i < 150 && upd.checking; i++) await new Promise((r) => setTimeout(r, 100));
    return !upd.error;
  }
  upd.checking = true;
  upd.error = '';
  renderUpdate();
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 12000);
    const res = await fetch(`https://api.github.com/repos/${UPDATE_REPO}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json' }, signal: ctl.signal, cache: 'no-store',
    }).finally(() => clearTimeout(timer));
    if (res.status === 404) throw new Error('Belum ada rilis di GitHub.');
    if (res.status === 403 || res.status === 429) throw new Error('Batas cek GitHub tercapai, coba lagi nanti.');
    if (!res.ok) throw new Error(`GitHub HTTP ${res.status}`);
    const rel = await res.json();
    const asset = (rel.assets || []).find((a) => a.name === 'PC-Remote.apk') || (rel.assets || []).find((a) => /\.apk$/i.test(a.name));
    if (!asset) throw new Error('Rilis terbaru tidak berisi APK.');
    upd.latest = { version: String(rel.tag_name).replace(/^v/i, ''), url: asset.browser_download_url, date: rel.published_at };
    local.set('updateCheckedAt', String(Date.now()));
    local.set('updateLatest', JSON.stringify(upd.latest));
    if (!silent && manual && !hasUpdate()) toast('✅ Aplikasi sudah versi terbaru');
    else if (!silent && !manual && hasUpdate()) toast(`⬆️ Update v${upd.latest.version} tersedia di Pengaturan`);
    return true;
  } catch (e) {
    upd.error = e.name === 'AbortError' ? 'Gagal mengecek: waktu habis.' : `Gagal mengecek: ${e.message}`;
    return false;
  } finally {
    upd.checking = false;
    renderUpdate();
  }
}

async function installUpdate() {
  if (!hasUpdate() || upd.installing) return;
  // Cek ulang dulu: info tersimpan bisa sudah usang (mis. tersimpan v1.1.18 padahal v1.1.19 sudah rilis).
  // Kalau GitHub tidak bisa dihubungi, tetap pakai info tersimpan.
  const before = upd.latest.version;
  await checkUpdate({ silent: true });
  upd.error = '';
  if (!hasUpdate()) { renderUpdate(); toast('✅ Aplikasi sudah versi terbaru'); return; }
  if (upd.latest.version !== before) toast(`⬆️ Ada versi lebih baru: v${upd.latest.version}`);
  const { allowed } = await AppUpdate.canInstall();
  if (!allowed) {
    upd.error = 'Izinkan "Pasang aplikasi tak dikenal" untuk PC Remote, lalu kembali dan tekan Update sekarang lagi.';
    renderUpdate();
    await AppUpdate.openInstallSettings();
    return;
  }
  upd.installing = true;
  upd.error = '';
  renderUpdate(0);
  const sub = await AppUpdate.addListener('progress', ({ percent }) => renderUpdate(percent));
  try {
    await AppUpdate.downloadAndInstall({ url: upd.latest.url });
  } catch (e) {
    upd.error = e.message || 'Gagal update.';
  } finally {
    sub.remove();
    upd.installing = false;
    renderUpdate();
  }
}

$('#updateBtn').addEventListener('click', () => (hasUpdate() ? installUpdate() : checkUpdate({ manual: true })));

async function initUpdate() {
  if (AppUpdate) {
    try { upd.current = (await AppUpdate.getInfo()).versionName || ''; } catch { /* abaikan */ }
    try { upd.latest = JSON.parse(local.get('updateLatest') || 'null'); } catch { upd.latest = null; }
  }
  renderUpdate();
  checkUpdateIfOlder(UPDATE_CHECK_EVERY_MS);
}
// Cek kalau pengecekan terakhir lebih lama dari maxAge.
function checkUpdateIfOlder(maxAge, opts) {
  const last = Number(local.get('updateCheckedAt')) || 0;
  if (AppUpdate && Date.now() - last > maxAge) checkUpdate(opts);
}
initUpdate().catch((e) => console.error(e));
// Aplikasi kembali dibuka setelah lama di latar belakang → cek lagi (maks tiap 1 jam).
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') checkUpdateIfOlder(UPDATE_CHECK_EVERY_MS);
});

// ---------- Sambung / kunci PIN / putus ----------
function showOnly(id) {
  for (const s of ['connect', 'lock', 'main']) $(`#${s}`).hidden = s !== id;
}

function showConnect(error) {
  showOnly('connect');
  $('#cfServer').value = cfg.server;
  $('#cfToken').value = '';
  const err = $('#cfError');
  err.hidden = !error;
  err.textContent = error || '';
}

// Hapus token & PIN dari HP (putus, token ditolak, atau PIN salah terlalu sering).
function logout(reason) {
  disableBio();
  stopWatch();
  endDashWait();
  resetPanel();
  state.stream?.abort();
  state.stream = null;
  cfg.token = '';
  vault.key = null;
  local.del('token');
  local.del('vault');
  local.del('pinFails');
  state.messages.clear();
  state.seq = 0;
  feed.textContent = '';
  showConnect(reason);
}

// --- Layar PIN: mode 'unlock' | 'create' | 'confirm' ---
const pin = { mode: 'unlock', value: '', first: '', pendingToken: '', busy: false };

// ---------- Sidik jari (BiometricPlugin) ----------
// PIN tetap kunci utama. Sidik jari hanya membuka PIN yang disimpan terenkripsi di Android Keystore,
// lalu PIN itu dipakai lewat jalur buka-kunci biasa.
const bio = {
  plugin: (() => { try { return window.pcNative ? window.pcNative('Biometric') : null; } catch { return null; } })(),
  status: 'unavailable', // available | none_enrolled | unavailable
  enabled: false,
  prompting: false,
};
async function refreshBio() {
  if (!bio.plugin) return;
  try {
    const r = await bio.plugin.call('status');
    bio.status = r.status || 'unavailable';
    bio.enabled = !!r.enabled && bio.status === 'available';
  } catch { bio.status = 'unavailable'; bio.enabled = false; }
  renderBio();
  // Layar kunci sudah tampil sebelum status diketahui (saat aplikasi baru dibuka) → tawarkan sidik jari sekarang.
  if (pin.mode === 'unlock' && !$('#lock').hidden) {
    $('#lockBio').hidden = !bio.enabled;
    if (bio.enabled) unlockWithBio();
  }
}
function renderBio() {
  const row = $('#bioRow');
  row.hidden = !bio.plugin || bio.status === 'unavailable';
  const toggle = $('#bioToggle');
  toggle.checked = bio.enabled;
  toggle.disabled = bio.status !== 'available';
  $('#bioNote').textContent = bio.status === 'none_enrolled'
    ? 'Daftarkan sidik jari di pengaturan HP dulu'
    : 'PIN tetap bisa dipakai kapan saja';
}
async function unlockWithBio() {
  if (!bio.plugin || !bio.enabled || bio.prompting || pin.busy) return;
  bio.prompting = true;
  try {
    const r = await bio.plugin.call('unlock');
    pin.value = String(r.secret || '');
    renderDots();
    await submitPin();
  } catch (e) {
    const code = e && e.code;
    if (code === 'invalidated' || code === 'not_enabled') {
      bio.enabled = false;
      $('#lockBio').hidden = true;
      pinError(e.message);
    } else if (code === 'lockout') {
      pinError('Terlalu banyak percobaan sidik jari. Pakai PIN.');
    } else if (code !== 'cancelled') {
      pinError(e.message || 'Sidik jari gagal, pakai PIN.');
    }
  } finally {
    bio.prompting = false;
  }
}
function disableBio() {
  bio.enabled = false;
  if (bio.plugin) Promise.resolve(bio.plugin.call('disable')).catch(() => {});
  renderBio();
}
function cancelBioSetup() {
  pin.value = '';
  showOnly('main');
  renderBio();
}
$('#lockBio').addEventListener('click', unlockWithBio);
$('#lockCancel').addEventListener('click', cancelBioSetup);
$('#bioToggle').addEventListener('change', (e) => {
  if (e.target.checked) {
    e.target.checked = false; // baru menyala setelah PIN & sidik jari dikonfirmasi
    showLock('bio', 'Masukkan PIN untuk mengaktifkan sidik jari.');
  } else {
    disableBio();
    toast('Sidik jari dimatikan, buka dengan PIN');
  }
});
refreshBio();
const PIN_MIN = 4;
const PIN_MAX = 6;

function showLock(mode, sub) {
  pin.mode = mode;
  pin.value = '';
  showOnly('lock');
  $('#lockTitle').textContent = mode === 'unlock' || mode === 'bio' ? 'Masukkan PIN' : mode === 'create' ? 'Buat PIN' : 'Ulangi PIN';
  $('#lockSub').textContent = sub || (mode === 'unlock'
    ? 'PC Remote terkunci'
    : `PIN ${PIN_MIN}–${PIN_MAX} angka untuk membuka aplikasi. Token PC disimpan terenkripsi dengan PIN ini.`);
  $('#lockError').hidden = true;
  $('#lockCancel').hidden = mode !== 'bio';
  $('#lockBio').hidden = !(mode === 'unlock' && bio.enabled);
  renderDots();
  // Sidik jari aktif → langsung tampilkan dialog sidik jari HP (PIN tetap bisa diketik).
  if (mode === 'unlock' && bio.enabled) setTimeout(() => { if (pin.mode === 'unlock' && !$('#lock').hidden) unlockWithBio(); }, 350);
}
function renderDots() {
  const dots = $('#pinDots');
  dots.textContent = '';
  const n = Math.max(PIN_MIN, pin.value.length);
  for (let i = 0; i < Math.min(PIN_MAX, n); i++) {
    const d = document.createElement('i');
    if (i < pin.value.length) d.className = 'on';
    dots.appendChild(d);
  }
}
function pinError(text) {
  const e = $('#lockError');
  e.textContent = text;
  e.hidden = false;
  const dots = $('#pinDots');
  dots.classList.remove('shake');
  void dots.offsetWidth;
  dots.classList.add('shake');
  if (navigator.vibrate) navigator.vibrate(120);
  pin.value = '';
  renderDots();
}

async function submitPin() {
  if (pin.busy) return;
  if (pin.value.length < PIN_MIN) return pinError(`PIN minimal ${PIN_MIN} angka`);
  const value = pin.value;
  if (pin.mode === 'create') {
    if (/^(\d)\1+$/.test(value) || '0123456789'.includes(value) || '9876543210'.includes(value)) {
      return pinError('PIN terlalu mudah ditebak (angka sama / berurutan)');
    }
    pin.first = value;
    return showLock('confirm', 'Ketik sekali lagi untuk memastikan.');
  }
  pin.busy = true;
  try {
    if (pin.mode === 'confirm') {
      if (value !== pin.first) { pin.first = ''; showLock('create'); return pinError('PIN tidak sama, ulangi'); }
      await createVault(value, pin.pendingToken);
      cfg.token = pin.pendingToken;
      pin.pendingToken = '';
      pin.first = '';
      startMain();
      return;
    }
    if (pin.mode === 'bio') {
      // Konfirmasi PIN sebelum menyimpannya untuk sidik jari (tidak dihitung sebagai percobaan salah).
      try { await openVault(value); } catch { return pinError('PIN salah'); }
      pin.value = '';
      try {
        await bio.plugin.call('enable', { secret: value });
        bio.enabled = true;
        toast('👆 Sidik jari aktif');
      } catch (e) {
        if (e && e.code !== 'cancelled') toast(`❌ ${e.message || 'Gagal mengaktifkan sidik jari'}`);
      }
      showOnly('main');
      renderBio();
      return;
    }
    // unlock
    try {
      cfg.token = await openVault(value);
      local.del('pinFails');
      if (state.started) { showOnly('main'); resumeAfterUnlock(); } else startMain();
    } catch {
      const fails = Number(local.get('pinFails') || 0) + 1;
      local.set('pinFails', String(fails));
      if (fails >= MAX_PIN_TRIES) {
        logout(`PIN salah ${MAX_PIN_TRIES}×. Token dihapus dari HP ini demi keamanan, sambungkan ulang.`);
        return;
      }
      pinError(`PIN salah. Sisa ${MAX_PIN_TRIES - fails} percobaan sebelum token dihapus.`);
    }
  } finally {
    pin.busy = false;
  }
}

$('#keypad').addEventListener('click', (e) => {
  const k = e.target.closest('button')?.dataset.k;
  if (!k) return;
  if (k === 'del') pin.value = pin.value.slice(0, -1);
  else if (k === 'ok') return submitPin();
  else if (pin.value.length < PIN_MAX) pin.value += k;
  $('#lockError').hidden = true;
  renderDots();
  if (pin.value.length === PIN_MAX) submitPin();
});

// Kunci aplikasi: token dibuang dari memori, sambungan ditutup; buka lagi dengan PIN.
function lockApp() {
  if (!vault.read()) return;
  state.stream?.abort();
  state.stream = null;
  cfg.token = '';
  vault.key = null;
  closeAllLayers();
  showLock('unlock');
}
function resumeAfterUnlock() {
  setConn('wait');
  state.retry = 0;
  loadInfo().catch(() => {});
  sync().catch(() => {});
  openStream();
  if (state.pendingChat) {
    state.pendingChat = false;
    if (state.pendingProject) selectProject(state.pendingProject);
    switchTab('feed');
  }
}
function closeAllLayers() {
  $('#sheet').hidden = true;
  $('#rdSheet').hidden = true;
  if (window.pcRemote) window.pcRemote.stop(); // aplikasi terkunci → berhenti mengambil gambar layar
  closeViewerNow();
  closeMsgMenuNow();
  closeSearch();
  // Entri history lama dibiarkan; pcHandleBack hanya mundur selama masih ada lapisan tercatat.
  layers.length = 0;
}

let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); return; }
  if (cfg.token && hiddenAt && Date.now() - hiddenAt > LOCK_AFTER_MS) lockApp();
  hiddenAt = 0;
});

$('#lockNow').addEventListener('click', lockApp);

$('#rotateToken').addEventListener('click', async () => {
  if (!confirm('Ganti token PC Remote? Perangkat lain yang memakai token lama langsung terputus.')) return;
  try {
    const r = await post('/api/token/rotate');
    const v = vault.read();
    cfg.token = r.token;
    if (claudeMonitor) Promise.resolve(claudeMonitor.call('updateToken', { token: r.token })).catch(() => {});
    await sealToken(r.token, vault.key, unb64(v.salt));
    toast('🔑 Token diganti dan disimpan terenkripsi');
    closeTop();
    state.retry = 0;
    openStream();
  } catch (e) {
    toast(`❌ ${e.message}`);
  }
});

$('#connectForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const server = normalizeServer($('#cfServer').value);
  const token = $('#cfToken').value.trim();
  const btn = $('#cfSubmit');
  const err = $('#cfError');
  btn.disabled = true;
  btn.textContent = 'Menghubungkan…';
  err.hidden = true;
  try {
    const health = await api('/api/health', { server, token, timeout: 8000 });
    if (health.app !== 'pc-remote-bot') throw new Error('Alamat itu bukan server PC Remote');
    await api('/api/info', { server, token, timeout: 8000 }).catch((x) => {
      throw x.status === 401 ? new Error('Token salah') : x;
    });
    cfg.server = server;
    local.set('server', server);
    pin.pendingToken = token;
    $('#cfToken').value = '';
    showLock('create');
  } catch (x) {
    err.textContent = x.message;
    err.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Sambungkan';
  }
});

function startMain() {
  state.started = true;
  showOnly('main');
  $('#setServer').textContent = cfg.server;
  showTab('home');
  resumeAfterUnlock();
}

// Awal: sudah ada vault → minta PIN; token polos dari versi lama → buat PIN dulu; belum ada → layar sambung.
if (cfg.server && vault.read()) showLock('unlock');
else if (cfg.server && local.get('token')) { pin.pendingToken = local.get('token'); showLock('create', 'Keamanan baru: buat PIN untuk mengunci aplikasi. Token PC akan disimpan terenkripsi.'); }
else showConnect();
