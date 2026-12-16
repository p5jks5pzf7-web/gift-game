'use strict';
/* Gift Game — сервер: настоящий рейтинг + рефералка. Без зависимостей, Node 18+ */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');

const PORT = +process.env.PORT || 3000;
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const BOT_LINK = (process.env.BOT_LINK || '').trim().replace(/[?#].*$/, '').replace(/\/+$/, ''); // https://t.me/ваш_бот/короткое_имя
const ADMIN_IDS = new Set((process.env.ADMIN_IDS || '').split(',').map(s => s.trim()).filter(Boolean));
const DATA_DIR = process.env.DATA_DIR || __dirname;
const REF_MIN_SCORE = +(process.env.REF_MIN_SCORE || 30); // сколько очков должен набрать друг, чтобы его засчитали
const AUTH_MAX_AGE = 3 * 24 * 3600; // сек

if (!BOT_TOKEN) { console.error('Не задана переменная BOT_TOKEN (токен бота из @BotFather)'); process.exit(1); }

/* ---------- хранилище (JSON-файл) ---------- */
const FILE = path.join(DATA_DIR, 'data.json');
let DB = { users: {}, refs: [] };
try { DB = Object.assign(DB, JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch (e) {}
const REFD = new Set(DB.refs.map(x => x.t)); // кто уже засчитан как приглашённый
let dirty = false;
function flush() {
  if (!dirty) return;
  dirty = false;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(DB));
    fs.renameSync(tmp, FILE);
  } catch (e) { console.error('Ошибка сохранения:', e.message); dirty = true; }
}
setInterval(flush, 5000);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { flush(); process.exit(0); });

/* ---------- проверка подписи Telegram (initData) ---------- */
const SECRET = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
function verify(initData) {
  if (typeof initData !== 'string' || !initData || initData.length > 4096) return null;
  const p = new URLSearchParams(initData);
  const hash = p.get('hash');
  if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return null;
  p.delete('hash');
  const str = [...p.entries()].map(([k, v]) => k + '=' + v).sort().join('\n');
  const h = crypto.createHmac('sha256', SECRET).update(str).digest('hex');
  if (!crypto.timingSafeEqual(Buffer.from(h), Buffer.from(hash))) return null;
  const age = Date.now() / 1000 - (+p.get('auth_date') || 0);
  if (age > AUTH_MAX_AGE) return null;
  try {
    const u = JSON.parse(p.get('user'));
    return u && Number.isSafeInteger(u.id) ? u : null;
  } catch (e) { return null; }
}

/* ---------- утилиты ---------- */
const clamp = (v, a, b) => Math.min(b, Math.max(a, Math.floor(+v) || 0));
const clean = (s, n) => [...String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f<>]/g, '').trim()].slice(0, n).join('');
const newUser = u => ({ id: String(u.id), un: '', name: '', nick: '', score: 0, av: { e: '🎅', g: 0 }, st: { lvl: 1, open: 0, kills: 0, best: 0, accs: 0 }, created: Date.now(), last: Date.now(), ban: 0 });
const pub = u => ({ id: u.id, n: u.nick || (u.un ? '@' + u.un : u.name), u: u.un, s: u.score, e: u.av.e, g: u.av.g });
const count = () => Object.keys(DB.users).length;
let RC = { t: 0, l: [] };
function ranked() {
  const n = Date.now();
  if (n - RC.t < 2000) return RC.l;
  RC.l = Object.values(DB.users).filter(x => !x.ban).sort((a, b) => b.score - a.score || a.created - b.created);
  RC.t = n;
  return RC.l;
}
const RL = new Map();
function limited(id) {
  const n = Date.now(), r = RL.get(id) || { t: n, c: 0 };
  if (n - r.t > 60000) { r.t = n; r.c = 0; }
  r.c++; RL.set(id, r);
  return r.c > 90;
}
setInterval(() => { const n = Date.now(); for (const [k, v] of RL) if (n - v.t > 120000) RL.delete(k); }, 120000);
const isAdmin = u => ADMIN_IDS.has(String(u.id));

/* ---------- методы API ---------- */
const H = {
  // вход в игру: создаёт игрока и (только для нового!) записывает, кто его пригласил
  hello(u, b) {
    let r = DB.users[u.id];
    const isNew = !r;
    if (isNew) r = DB.users[u.id] = newUser(u);
    r.un = clean(u.username, 40);
    r.name = clean(u.first_name || 'Игрок', 40);
    r.last = Date.now();
    const ref = String(b.ref || '');
    if (isNew && /^\d{1,15}$/.test(ref) && ref !== String(u.id) && DB.users[ref] && !REFD.has(String(u.id))) {
      DB.refs.push({ f: ref, t: String(u.id), c: 0, d: Date.now() });
      REFD.add(String(u.id));
    }
    dirty = true;
    if (isNew) flush();
    return { ok: 1, botLink: BOT_LINK, total: count(), min: REF_MIN_SCORE, admin: isAdmin(u) ? 1 : 0 };
  },

  // игрок присылает свои очки/профиль
  sync(u, b) {
    const r = DB.users[u.id];
    if (!r) return { error: 'hello first' };
    r.score = clamp(b.score, 0, 1e9);
    r.nick = clean(b.nick, 20);
    const a = b.av || {}, s = b.st || {};
    r.av = { e: clean(a.e, 8) || '🎅', g: clamp(a.g, 0, 5) };
    r.st = { lvl: clamp(s.lvl, 1, 9999), open: clamp(s.open, 0, 1e9), kills: clamp(s.kills, 0, 1e9), best: clamp(s.best, 0, 1e9), accs: clamp(s.accs, 0, 999) };
    r.un = clean(u.username, 40);
    r.name = clean(u.first_name || 'Игрок', 40);
    r.last = Date.now();
    dirty = true;
    return { ok: 1 };
  },

  top(u) {
    const r = DB.users[u.id];
    if (r) { r.last = Date.now(); dirty = true; }
    const l = ranked(), i = l.findIndex(x => x.id === String(u.id));
    return { ok: 1, top: l.slice(0, 20).map(pub), rank: i + 1, total: l.length };
  },

  // профиль другого игрока: по id или по username
  user(u, b) {
    let r = null;
    if (b.id != null && /^\d{1,15}$/.test(String(b.id))) r = DB.users[String(b.id)];
    else {
      const q = clean(b.q, 40).replace(/^@/, '').toLowerCase();
      if (q) r = Object.values(DB.users).find(x => x.un && x.un.toLowerCase() === q);
    }
    if (!r || r.ban) return { ok: 1, found: 0 };
    const i = ranked().findIndex(x => x.id === r.id);
    return { ok: 1, found: 1, p: Object.assign(pub(r), { rank: i + 1, st: r.st, last: r.last }) };
  },

  // забрать награды за приглашённых друзей (каждый засчитывается один раз)
  'ref/claim'(u) {
    const id = String(u.id);
    let n = 0, claimed = 0, pending = 0;
    for (const x of DB.refs) {
      if (x.f !== id) continue;
      if (x.c) { claimed++; continue; }
      const t = DB.users[x.t];
      if (t && !t.ban && t.score >= REF_MIN_SCORE) { x.c = 1; n++; claimed++; } else pending++;
    }
    if (n) { dirty = true; flush(); }
    return { ok: 1, n, claimed, pending, min: REF_MIN_SCORE };
  },

  /* --- админ (только Telegram ID из ADMIN_IDS) --- */
  'admin/list'(u) {
    if (!isAdmin(u)) return { error: 'forbidden' };
    const list = Object.values(DB.users).sort((a, b) => b.score - a.score).slice(0, 50).map(x => Object.assign(pub(x), { b: x.ban ? 1 : 0 }));
    return { ok: 1, list, total: count() };
  },
  'admin/ban'(u, b) {
    if (!isAdmin(u)) return { error: 'forbidden' };
    const r = DB.users[String(b.id)];
    if (!r) return { error: 'no user' };
    r.ban = b.ban ? 1 : 0; RC.t = 0; dirty = true; flush();
    return { ok: 1 };
  }
};

/* ---------- HTTP ---------- */
function readBody(req) {
  return new Promise((ok, no) => {
    let d = '', n = 0;
    req.on('data', c => { n += c.length; if (n > 20000) { no(new Error('big')); req.destroy(); } else d += c; });
    req.on('end', () => { try { ok(JSON.parse(d || '{}')); } catch (e) { no(e); } });
    req.on('error', no);
  });
}
function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const url = (req.url || '/').split('?')[0];

  if (req.method === 'GET' && (url === '/' || url === '/index.html')) {
    return fs.readFile(path.join(__dirname, 'index.html'), (e, buf) => {
      if (e) { res.writeHead(404); return res.end('index.html не найден рядом с server.js'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(buf);
    });
  }
  if (req.method === 'GET' && url === '/health') return send(res, 200, { ok: 1, players: count() });

  if (req.method === 'POST' && url.startsWith('/api/')) {
    const name = url.slice(5);
    if (!Object.prototype.hasOwnProperty.call(H, name)) return send(res, 404, { error: 'unknown method' });
    let b;
    try { b = await readBody(req); } catch (e) { return send(res, 400, { error: 'bad request' }); }
    const u = verify(b.initData);
    if (!u) return send(res, 401, { error: 'auth' });
    if (limited(u.id)) return send(res, 429, { error: 'too many requests' });
    try { return send(res, 200, H[name](u, b)); }
    catch (e) { console.error(e); return send(res, 500, { error: 'server' }); }
  }
  res.writeHead(404); res.end('not found');
}).listen(PORT, () => console.log('Gift Game сервер запущен на порту ' + PORT + ' · игроков: ' + count()));
