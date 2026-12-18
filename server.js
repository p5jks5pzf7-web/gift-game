/* Сервер для игры. Без зависимостей, нужен только Node 18+.
   Запуск:  BOT_TOKEN=123:ABC node server.js
   Положите рядом index.html — сервер отдаст его сам, адрес API менять не нужно.

   Необязательные переменные окружения:
     PORT           порт (по умолчанию 3000)
     DATA_DIR       где хранить db.json и папку videos (на хостинге укажите постоянный диск/Volume!)
     ADMIN_IDS      Telegram ID админов через запятую (могут удалять любые видео)
     MAX_VIDEO_MB   максимум размера одного видео, МБ (по умолчанию 50)
     MAX_VIDEOS     максимум видео на одного игрока (по умолчанию 5)
     MAX_TOTAL_MB   общий лимит места под видео, МБ (по умолчанию 3000)

   Проверка, что сервер жив:  откройте в браузере  https://ВАШ-АДРЕС/api/ping */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { pipeline, Transform } = require('stream');
const PORT = process.env.PORT || 3000, TOKEN = process.env.BOT_TOKEN || '';
const DATA_DIR = process.env.DATA_DIR || __dirname;
const DB_FILE = path.join(DATA_DIR, 'db.json'), VID_DIR = path.join(DATA_DIR, 'videos');
const MAX_MB = +process.env.MAX_VIDEO_MB || 50, MAX_VIDEO = MAX_MB * 1048576;
const MAX_VIDEOS = +process.env.MAX_VIDEOS || 5;
const MAX_TOTAL = (+process.env.MAX_TOTAL_MB || 3000) * 1048576;
const ADMINS = String(process.env.ADMIN_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
try { fs.mkdirSync(VID_DIR, { recursive: true }); } catch (e) { console.error('Не удалось создать папку videos:', e.message); }

let db = { players: {}, chat: [], seq: 1, likes: {}, videos: [] };
try { db = Object.assign(db, JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))); } catch (e) {}
if (!Array.isArray(db.videos)) db.videos = [];

/* Сохранение: во временный файл + переименование, чтобы db.json не портился при перезапуске хостинга */
let dirty = false, writing = false;
function saveNow(sync) {
  if (!sync && writing) return;
  dirty = false;
  const tmp = DB_FILE + '.tmp', data = JSON.stringify(db);
  if (sync) { try { fs.writeFileSync(tmp, data); fs.renameSync(tmp, DB_FILE); } catch (e) { console.error('Ошибка сохранения:', e.message); } return; }
  writing = true;
  fs.writeFile(tmp, data, e => {
    if (e) { writing = false; dirty = true; return console.error('Ошибка сохранения:', e.message); }
    fs.rename(tmp, DB_FILE, e2 => { writing = false; if (e2) { dirty = true; console.error('Ошибка сохранения:', e2.message); } });
  });
}
setInterval(() => { if (dirty) saveNow(); }, 3000);
['SIGTERM', 'SIGINT'].forEach(s => process.on(s, () => { saveNow(true); process.exit(0); }));
/* сервер не должен падать из-за одной неожиданной ошибки */
process.on('uncaughtException', e => console.error('Ошибка:', e));
process.on('unhandledRejection', e => console.error('Ошибка:', e));

let lastAuthLog = 0;
function auth(initData) {
  if (!initData || typeof initData !== 'string') return null;
  const p = new URLSearchParams(initData), hash = p.get('hash');
  if (TOKEN) {
    p.delete('hash');
    const str = [...p.entries()].map(([k, v]) => k + '=' + v).sort().join('\n');
    const key = crypto.createHmac('sha256', 'WebAppData').update(TOKEN).digest();
    if (crypto.createHmac('sha256', key).update(str).digest('hex') !== hash) {
      if (Date.now() - lastAuthLog > 6e4) { lastAuthLog = Date.now(); console.log('Подпись Telegram не совпала: проверьте BOT_TOKEN — это должен быть токен того бота, из которого открыто Mini App.'); }
      return null;
    }
  }
  try { const u = JSON.parse(p.get('user')); return u && u.id ? u : null; } catch (e) { return null; }
}
const touch = (u, extra) => {
  const o = db.players[u.id] || (db.players[u.id] = { id: u.id });
  Object.assign(o, { u: u.username || '', fn: u.first_name || '', last: Date.now() }, extra || {});
  dirty = true; return o;
};
const clean = (s, n) => String(s == null ? '' : s).slice(0, n);
const isAdm = u => ADMINS.includes(String(u.id));

/* ---- видео ---- */
const VEXT = { 'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/webm': '.webm' };
const VMIME = { '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm' };
const MP4_ATOMS = ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip'];
const sniff = (d, ext) => d.length >= 12 && (ext === '.webm'
  ? (d[0] === 0x1a && d[1] === 0x45 && d[2] === 0xdf && d[3] === 0xa3)
  : MP4_ATOMS.includes(d.toString('latin1', 4, 8)));
const vidsOf = uid => db.videos.filter(v => String(v.uid) === String(uid)).sort((a, b) => b.t - a.t).map(v => ({ id: v.id, t: v.t, s: v.size }));
const bad = m => { const e = new Error(m); e.custom = true; return e; };

function upload(req, res, cors) {
  const done = o => {
    if (res.headersSent) return;
    res.writeHead(200, Object.assign({ 'Content-Type': 'application/json', Connection: 'close' }, cors));
    res.end(JSON.stringify(o));
  };
  const fail = m => { req.resume(); done({ ok: false, err: m }); };
  const u = auth(req.headers['x-init-data']);
  if (!u) return fail('auth');
  const ext = VEXT[String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase()];
  if (!ext) return fail('Нужен видеофайл MP4, MOV или WebM');
  const len = +req.headers['content-length'] || 0;
  if (len > MAX_VIDEO) return fail('Видео больше ' + MAX_MB + ' МБ');
  if (vidsOf(u.id).length >= MAX_VIDEOS) return fail('Максимум ' + MAX_VIDEOS + ' видео — удалите лишнее');
  if (db.videos.reduce((a, v) => a + (v.size || 0), 0) + len > MAX_TOTAL) return fail('На сервере закончилось место под видео');
  touch(u);
  const id = crypto.randomBytes(12).toString('hex'), file = id + ext, fp = path.join(VID_DIR, file);
  let size = 0, first = true;
  const guard = new Transform({
    transform(ch, enc, cb) {
      if (first) { first = false; if (!sniff(ch, ext)) return cb(bad('Файл не похож на видео')); }
      size += ch.length;
      if (size > MAX_VIDEO) return cb(bad('Видео больше ' + MAX_MB + ' МБ'));
      cb(null, ch);
    }
  });
  pipeline(req, guard, fs.createWriteStream(fp), err => {
    if (!err && size < 2048) err = bad('Файл слишком маленький');
    if (!err && vidsOf(u.id).length >= MAX_VIDEOS) err = bad('Максимум ' + MAX_VIDEOS + ' видео — удалите лишнее');
    if (err) {
      fs.unlink(fp, () => {});
      return done({ ok: false, err: err.custom ? err.message : err.message === 'Premature close' ? 'Загрузка прервана' : 'Не удалось сохранить видео' });
    }
    const v = { id, uid: u.id, file, mime: VMIME[ext], size, t: Date.now() };
    db.videos.push(v); dirty = true;
    done({ ok: true, v: { id, t: v.t, s: size } });
  });
}

/* отдача видео с поддержкой Range (без него видео не играет на iPhone) */
function serveMedia(req, res, id) {
  const v = db.videos.find(x => x.id === id);
  if (!v) { res.writeHead(404); return res.end('not found'); }
  const fp = path.join(VID_DIR, v.file);
  fs.stat(fp, (e, st) => {
    if (e) { res.writeHead(404); return res.end('not found'); }
    const h = { 'Content-Type': v.mime, 'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Access-Control-Allow-Origin': '*' };
    let start = 0, end = st.size - 1, code = 200;
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && (m[1] || m[2])) {
      if (m[1] === '') start = Math.max(0, st.size - +m[2]);
      else { start = +m[1]; if (m[2]) end = Math.min(end, +m[2]); }
      if (start > end || start >= st.size) { res.writeHead(416, { 'Content-Range': 'bytes */' + st.size }); return res.end(); }
      code = 206; h['Content-Range'] = 'bytes ' + start + '-' + end + '/' + st.size;
    }
    h['Content-Length'] = end - start + 1;
    res.writeHead(code, h);
    if (req.method === 'HEAD') return res.end();
    const s = fs.createReadStream(fp, { start, end });
    s.on('error', () => res.destroy());
    res.on('close', () => s.destroy());
    s.pipe(res);
  });
}

const H = {
  '/hello': (u) => { touch(u); return { ok: true, maxVideos: MAX_VIDEOS, maxVideoMB: MAX_MB }; },
  '/sync': (u, b) => { touch(u, { s: +b.score || 0, n: clean(b.nick, 32) || u.first_name || 'Игрок', e: '🎅', av: b.av, st: b.st || {} }); return { ok: true }; },
  '/top': (u) => {
    const all = Object.values(db.players).filter(p => p.s != null).sort((a, b) => b.s - a.s);
    const i = all.findIndex(p => p.id === u.id);
    const vc = {}; db.videos.forEach(v => { vc[v.uid] = (vc[v.uid] || 0) + 1; });
    return { ok: true, total: all.length, rank: i + 1, top: all.slice(0, 50).map(p => ({ id: p.id, n: p.n, e: p.e || '🎅', s: p.s, v: vc[p.id] || 0 })) };
  },
  '/user': (u, b) => {
    const q = clean(b.q, 40).replace(/^@/, '').toLowerCase();
    const p = b.id ? db.players[b.id] : Object.values(db.players).find(x => (x.u || '').toLowerCase() === q || (x.n || '').toLowerCase() === q);
    if (!p) return { ok: true, found: false };
    const all = Object.values(db.players).filter(x => x.s != null).sort((a, c) => c.s - a.s);
    return { ok: true, found: true, p: { id: p.id, n: p.n, u: p.u, e: p.e, g: 0, s: p.s, st: p.st, last: p.last, rank: all.indexOf(p) + 1, vids: vidsOf(p.id) } };
  },
  '/video/list': (u, b) => ({ ok: true, list: vidsOf(b.uid || u.id) }),
  '/video/delete': (u, b) => {
    const i = db.videos.findIndex(v => v.id === b.id);
    if (i < 0) return { ok: false, err: 'Нет такого видео' };
    const v = db.videos[i];
    if (String(v.uid) !== String(u.id) && !isAdm(u)) return { ok: false, err: 'Это чужое видео' };
    db.videos.splice(i, 1); fs.unlink(path.join(VID_DIR, v.file), () => {}); dirty = true;
    return { ok: true };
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
  const url = req.url.split('?')[0];
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
  if (req.method === 'GET' && url === '/api/ping') {
    res.writeHead(200, Object.assign({ 'Content-Type': 'application/json' }, cors));
    return res.end(JSON.stringify({ ok: true, time: Date.now(), players: Object.keys(db.players).length, videos: db.videos.length, tokenSet: !!TOKEN }));
  }
  const mm = /^\/media\/([a-f0-9]{24})(?:\.\w+)?$/.exec(url);
  if (mm && (req.method === 'GET' || req.method === 'HEAD')) return serveMedia(req, res, mm[1]);
  if (req.method === 'POST' && url === '/api/video/upload') return upload(req, res, cors);
  if (req.method === 'POST' && req.url.startsWith('/api/')) {
    let raw = '', dead = false; req.on('data', d => { raw += d; if (raw.length > 2e6) { dead = true; req.destroy(); } });
    req.on('end', () => {
      if (dead) return;
      let out = { ok: false };
      try {
        const b = JSON.parse(raw || '{}'), ep = url.slice(4);
        const u = auth(b.initData || req.headers['x-init-data']);
        if (!u) out = { ok: false, err: 'auth' };
        else if (!Object.prototype.hasOwnProperty.call(H, ep)) out = { ok: false, err: 'nohandler' };
        else out = H[ep](u, b);
      } catch (e) { console.error('Ошибка в', req.url, e.message); out = { ok: false }; }
      res.writeHead(200, Object.assign({ 'Content-Type': 'application/json' }, cors)); res.end(JSON.stringify(out));
    });
    return;
  }
  const f = path.join(__dirname, 'index.html');
  fs.readFile(f, (e, d) => { if (e) { res.writeHead(404); return res.end('index.html не найден'); } res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }); res.end(d); });
}).listen(PORT, () => console.log('Сервер на порту ' + PORT + (TOKEN ? '' : ' (BOT_TOKEN не задан — подпись Telegram не проверяется!)')));
