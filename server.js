/* Сервер для игры. Без зависимостей, нужен только Node 18+.
   Запуск:  BOT_TOKEN=123:ABC node server.js
   Положите рядом index.html — сервер отдаст его сам, адрес API менять не нужно. */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PORT = process.env.PORT || 3000, TOKEN = process.env.BOT_TOKEN || '';
const DB_FILE = path.join(process.env.DATA_DIR || __dirname, 'db.json');
let db = { players: {}, chat: [], seq: 1, likes: {} };
try { db = Object.assign(db, JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))); } catch (e) {}
let dirty = false;
setInterval(() => { if (dirty) { dirty = false; fs.writeFile(DB_FILE, JSON.stringify(db), () => {}); } }, 3000);

function auth(initData) {
  if (!initData) return null;
  const p = new URLSearchParams(initData), hash = p.get('hash');
  if (TOKEN) {
    p.delete('hash');
    const str = [...p.entries()].map(([k, v]) => k + '=' + v).sort().join('\n');
    const key = crypto.createHmac('sha256', 'WebAppData').update(TOKEN).digest();
    if (crypto.createHmac('sha256', key).update(str).digest('hex') !== hash) return null;
  }
  try { return JSON.parse(p.get('user')); } catch (e) { return null; }
}
const touch = (u, extra) => {
  const o = db.players[u.id] || (db.players[u.id] = { id: u.id });
  Object.assign(o, { u: u.username || '', fn: u.first_name || '', last: Date.now() }, extra || {});
  dirty = true; return o;
};
const clean = (s, n) => String(s == null ? '' : s).slice(0, n);

const H = {
  '/hello': (u) => { touch(u); return { ok: true }; },
  '/sync': (u, b) => { touch(u, { s: +b.score || 0, n: clean(b.nick, 32) || u.first_name || 'Игрок', e: '🎅', av: b.av, st: b.st || {} }); return { ok: true }; },
  '/top': (u) => {
    const all = Object.values(db.players).filter(p => p.s != null).sort((a, b) => b.s - a.s);
    const i = all.findIndex(p => p.id === u.id);
    return { ok: true, total: all.length, rank: i + 1, top: all.slice(0, 50).map(p => ({ id: p.id, n: p.n, e: p.e || '🎅', s: p.s })) };
  },
  '/user': (u, b) => {
    const q = clean(b.q, 40).replace(/^@/, '').toLowerCase();
    const p = b.id ? db.players[b.id] : Object.values(db.players).find(x => (x.u || '').toLowerCase() === q || (x.n || '').toLowerCase() === q);
    if (!p) return { ok: true, found: false };
    const all = Object.values(db.players).filter(x => x.s != null).sort((a, c) => c.s - a.s);
    return { ok: true, found: true, p: { id: p.id, n: p.n, u: p.u, e: p.e, g: 0, s: p.s, st: p.st, last: p.last, rank: all.indexOf(p) + 1 } };
  },
  '/chat/list': (u) => ({
    ok: true,
    msgs: db.chat.slice(-100).map(m => Object.assign({}, m, { lk: (db.likes[m.id] || []).includes(u.id) ? 1 : 0, likes: (db.likes[m.id] || []).length }))
  }),
  '/chat/send': (u, b) => {
    const tx = clean(b.tx, 500).trim(); if (!tx && !b.vid) return { ok: false, err: 'Пустое сообщение' };
    const p = touch(u), last = p.lastMsg || 0;
    if (Date.now() - last < 800) return { ok: false, err: 'Слишком часто' };
    p.lastMsg = Date.now();
    const vid = /^[\w-]{11}$/.test(b.vid || '') ? b.vid : '';
    db.chat.push({ id: 'c' + db.seq++, uid: u.id, tx, vid, n: clean(b.nick, 32) || u.first_name || 'Игрок', p: b.p, c: b.c, num: clean(b.num, 20), t: Date.now() });
    if (db.chat.length > 300) db.chat = db.chat.slice(-200);
    dirty = true; return { ok: true };
  },
  '/chat/like': (u, b) => {
    const a = db.likes[b.id] || (db.likes[b.id] = []), i = a.indexOf(u.id);
    if (b.on && i < 0) a.push(u.id); if (!b.on && i >= 0) a.splice(i, 1);
    dirty = true; return { ok: true };
  },
  '/withdraw': (u, b) => { (db.wd = db.wd || []).push({ uid: u.id, r: b, t: Date.now() }); dirty = true; return { ok: true }; },
  '/withdraw/my': (u) => ({ ok: true, list: (db.wd || []).filter(x => x.uid === u.id).map(x => x.r) }),
  '/ref/claim': () => ({ ok: true, n: 0 })
};

http.createServer((req, res) => {
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
  if (req.method === 'POST' && req.url.startsWith('/api/')) {
    let raw = ''; req.on('data', d => { raw += d; if (raw.length > 2e6) req.destroy(); });
    req.on('end', () => {
      let out = { ok: false };
      try {
        const b = JSON.parse(raw || '{}'), ep = req.url.slice(4).split('?')[0];
        const u = auth(b.initData || req.headers['x-init-data']);
        if (u && H[ep]) out = H[ep](u, b);
      } catch (e) { out = { ok: false }; }
      res.writeHead(200, Object.assign({ 'Content-Type': 'application/json' }, cors)); res.end(JSON.stringify(out));
    });
    return;
  }
  const f = path.join(__dirname, 'index.html');
  fs.readFile(f, (e, d) => { if (e) { res.writeHead(404); return res.end('index.html не найден'); } res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(d); });
}).listen(PORT, () => console.log('Сервер на порту ' + PORT + (TOKEN ? '' : ' (BOT_TOKEN не задан — подпись Telegram не проверяется!)')));
