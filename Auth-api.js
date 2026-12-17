'use strict';
/*
 * Monitor CMS — ระบบล็อกอิน (ผู้ใช้ + เซสชัน)
 *
 *   POST /api/auth/login            { username, password }          → ตั้งคุกกี้ cms_sid
 *   POST /api/auth/logout                                           → ล้างเซสชัน
 *   GET  /api/auth/me[?setup=1]     → { ok, required, user|null }   (setup=1 บอกด้วยว่ามีผู้ใช้ในระบบหรือยัง)
 *   POST /api/auth/change-password  { current, next }               (ต้องล็อกอินอยู่)
 *
 * เปิดบังคับล็อกอิน: ใส่ MONITOR_REQUIRE_LOGIN=1 ใน .env  (ค่าเริ่มต้น = ปิด จึงไม่ล็อกตัวเองออกก่อนมีผู้ใช้)
 *   MONITOR_SESSION_HOURS=12        อายุเซสชัน (ชั่วโมง)
 *   MONITOR_COOKIE_SECURE=1         ใส่เมื่อใช้ HTTPS เท่านั้น
 *
 * รหัสผ่านเก็บเป็น scrypt (มี salt) ไม่เก็บรหัสจริง · โทเคนเซสชันเก็บในฐานข้อมูลเป็น SHA-256 เท่านั้น
 * เพิ่มผู้ใช้: node create-user.js add <username>
 */
const crypto = require('crypto');
const db = require('./db');

const COOKIE = 'cms_sid';
const MAX_FAILS = 5, LOCK_MIN = 5;
let H = null;          // { sendJson, readBody, httpError, env }
function init(helpers) { H = helpers; }
const env = () => (H && H.env) || {};
const required = () => /^(1|true|yes|on)$/i.test(String(env().monitor_require_login || ''));
const sessionHours = () => Math.min(Math.max(parseInt(env().monitor_session_hours, 10) || 12, 1), 24 * 30);

// ---------------------------------------------------------------- รหัสผ่าน
const scrypt = (pw, salt, n, r, p) => new Promise((ok, no) => crypto.scrypt(pw, salt, 32, { N: n, r, p, maxmem: 64 * 1024 * 1024 }, (e, k) => e ? no(e) : ok(k)));
async function hashPassword(pw) {
    const salt = crypto.randomBytes(16);
    const k = await scrypt(pw, salt, 16384, 8, 1);
    return ['scrypt', 16384, 8, 1, salt.toString('base64'), k.toString('base64')].join('$');
}
async function verifyPassword(pw, stored) {
    try {
        const [alg, n, r, p, s, h] = String(stored || '').split('$');
        if (alg !== 'scrypt') return false;
        const want = Buffer.from(h, 'base64');
        const got = await scrypt(pw, Buffer.from(s, 'base64'), +n, +r, +p);
        return want.length === got.length && crypto.timingSafeEqual(want, got);
    } catch (e) { return false; }
}
let DUMMY = null;      // ตรวจรหัสกับค่าหลอกเมื่อไม่พบชื่อผู้ใช้ — เวลาตอบเท่ากัน ไม่เผยว่าชื่อนี้มีอยู่จริง
const dummyHash = async () => DUMMY || (DUMMY = await hashPassword('x' + crypto.randomBytes(8).toString('hex')));

// ---------------------------------------------------------------- คุกกี้ / เซสชัน
function cookies(req) {
    const out = {};
    String(req.headers.cookie || '').split(';').forEach(p => { const i = p.indexOf('='); if (i > 0) out[p.slice(0, i).trim()] = p.slice(i + 1).trim(); });
    return out;
}
const sha = t => crypto.createHash('sha256').update(t).digest('hex');
function setCookie(res, value, maxAgeSec) {
    const secure = /^(1|true|yes|on)$/i.test(String(env().monitor_cookie_secure || ''));
    res.setHeader('Set-Cookie', COOKIE + '=' + value + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + maxAgeSec + (secure ? '; Secure' : ''));
}
const cache = new Map();     // sha(token) -> { user, until }   แคช 30 วินาที ลดการเรียก DB ทุกคำขอ
async function userFrom(req) {
    if (req.__user !== undefined) return req.__user;
    const tok = cookies(req)[COOKIE];
    let user = null;
    if (tok && /^[A-Za-z0-9_-]{30,80}$/.test(tok)) {
        const key = sha(tok), c = cache.get(key);
        if (c && c.until > Date.now()) user = c.user;
        else {
            try { user = await db.sessionUser(key); } catch (e) { user = null; }
            if (user) cache.set(key, { user, until: Date.now() + 30000 }); else cache.delete(key);
        }
    }
    return (req.__user = user);
}
const publicUser = u => u && { id: u.id, username: u.username, display_name: u.display_name || u.username, role: u.role };

// ---------------------------------------------------------------- จำกัดความถี่ตาม IP
const ipFails = new Map();
const ipOf = req => (req.socket.remoteAddress || '?').replace(/^::ffff:/, '');
function ipBlocked(ip) { const f = ipFails.get(ip); return !!(f && f.until > Date.now()); }
function ipFail(ip) { const f = ipFails.get(ip) || { n: 0, until: 0 }; f.n++; if (f.n >= 10) { f.until = Date.now() + 5 * 60000; f.n = 0; } ipFails.set(ip, f); }

// ---------------------------------------------------------------- ด่านตรวจ: หน้าไหนต้องล็อกอิน
// สาธารณะเสมอ: หน้าล็อกอิน, /api/auth/*, ไฟล์ที่ไม่ใช่ .html (รูป/สคริปต์/วิดีโอ), หน้าสไลด์ (slide*) และ API ที่จอ Pi ใช้ (/api/slides, /api/time, /api/kiosk-config)
const PUBLIC_API = new Set(['/api/slides', '/api/time', '/api/kiosk-config']);
function isPublic(pathname) {
    let p; try { p = decodeURIComponent(pathname).toLowerCase(); } catch (e) { return false; }
    if (p === '/login' || p === '/login.html' || p === '/__ver') return true;
    if (p.startsWith('/api/auth/') || PUBLIC_API.has(p)) return true;
    if (p.startsWith('/api/')) return false;
    const base = p.split('/').pop();
    if (/^slide/.test(base)) return true;
    const dot = base.lastIndexOf('.');
    if (dot > 0 && base.slice(dot) !== '.html' && base.slice(dot) !== '.htm') return true;
    return false;
}
// คืน true ถ้าตอบไปแล้ว (เด้งไปหน้าล็อกอิน / 401)
async function gate(req, res, url) {
    if (!required() || isPublic(url.pathname)) return false;
    if (await userFrom(req)) return false;
    if (url.pathname.startsWith('/api/')) { H.sendJson(res, { ok: false, login: true, message: 'กรุณาเข้าสู่ระบบ' }, 401); return true; }
    const next = url.pathname + url.search;
    res.writeHead(302, { Location: '/Login.html?next=' + encodeURIComponent(next), 'Cache-Control': 'no-store' });
    res.end();
    return true;
}

// ---------------------------------------------------------------- API
async function json(req) {
    if (!/^application\/json/i.test(req.headers['content-type'] || '')) throw H.httpError(415, 'ต้องส่งเป็น JSON');
    const o = req.headers.origin;
    if (o) { let h = ''; try { h = new URL(o).host; } catch (e) { /* ignore */ } if (h !== req.headers.host) throw H.httpError(403, 'Origin ไม่ถูกต้อง'); }   // กัน CSRF จากเว็บอื่น
    try { return JSON.parse(await H.readBody(req, 8 * 1024)) || {}; } catch (e) { if (e.status) throw e; throw H.httpError(400, 'JSON ไม่ถูกต้อง'); }
}
const str = (v, n) => String(v == null ? '' : v).slice(0, n);

async function login(req, res) {
    const ip = ipOf(req);
    if (ipBlocked(ip)) throw H.httpError(429, 'พยายามเข้าสู่ระบบผิดหลายครั้ง กรุณารอสักครู่แล้วลองใหม่');
    const b = await json(req);
    const username = str(b.username, 50).trim().toLowerCase(), password = str(b.password, 200);
    if (!username || !password) throw H.httpError(400, 'กรุณากรอกชื่อผู้ใช้และรหัสผ่าน');
    const ua = str(req.headers['user-agent'], 200);
    const u = await db.userByName(username);
    if (u && u.locked_until && new Date(u.locked_until) > new Date()) {
        await db.logLogin(username, u.id, false, ip, ua);
        throw H.httpError(429, 'บัญชีถูกล็อกชั่วคราว เนื่องจากใส่รหัสผิดหลายครั้ง กรุณารอ ' + LOCK_MIN + ' นาที');
    }
    const ok = await verifyPassword(password, u ? u.password_hash : await dummyHash());
    if (!u || !ok || !u.is_active) {
        ipFail(ip);
        if (u) await db.failLogin(u.id, MAX_FAILS, LOCK_MIN);
        await db.logLogin(username, u ? u.id : null, false, ip, ua);
        throw H.httpError(401, 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง');      // ข้อความเดียวกันทุกกรณี ไม่บอกว่าผิดที่ไหน
    }
    ipFails.delete(ip);
    const tok = crypto.randomBytes(32).toString('base64url');
    await db.createSession(sha(tok), u.id, sessionHours(), ip, ua);
    await db.okLogin(u.id, ip);
    await db.logLogin(username, u.id, true, ip, ua);
    setCookie(res, tok, sessionHours() * 3600);
    H.sendJson(res, { ok: true, user: publicUser(u) });
}
async function logout(req, res) {
    await json(req).catch(() => ({}));
    const tok = cookies(req)[COOKIE];
    if (tok) { const k = sha(tok); cache.delete(k); try { await db.deleteSession(k); } catch (e) { /* ignore */ } }
    setCookie(res, '', 0);
    H.sendJson(res, { ok: true });
}
async function changePassword(req, res) {
    const me = await userFrom(req);
    if (!me) throw H.httpError(401, 'กรุณาเข้าสู่ระบบ');
    const b = await json(req);
    const cur = str(b.current, 200), next = str(b.next, 200);
    if (next.length < 8) throw H.httpError(400, 'รหัสผ่านใหม่ต้องยาวอย่างน้อย 8 ตัวอักษร');
    const u = await db.userByName(me.username);
    if (!u || !(await verifyPassword(cur, u.password_hash))) throw H.httpError(401, 'รหัสผ่านปัจจุบันไม่ถูกต้อง');
    await db.setPassword(u.id, await hashPassword(next));
    const keep = cookies(req)[COOKIE];
    await db.deleteUserSessions(u.id, keep ? sha(keep) : '');       // ออกจากระบบทุกเครื่องอื่น เหลือเครื่องนี้
    cache.clear();
    H.sendJson(res, { ok: true, message: 'เปลี่ยนรหัสผ่านแล้ว (เครื่องอื่นที่ล็อกอินอยู่ถูกออกจากระบบ)' });
}

// คืน true ถ้าเป็นคำขอ /api/auth/* และจัดการแล้ว
async function handle(req, res, url) {
    const p = url.pathname;
    if (!p.startsWith('/api/auth/')) return false;
    try {
        if (p === '/api/auth/me' && req.method === 'GET') {
            const user = await userFrom(req);
            const out = { ok: true, required: required(), user: publicUser(user) };
            if (url.searchParams.get('setup') === '1') { try { out.hasUsers = (await db.countUsers()) > 0; } catch (e) { out.dbError = true; } }
            H.sendJson(res, out); return true;
        }
        if (req.method !== 'POST') throw H.httpError(405, 'Method Not Allowed');
        if (p === '/api/auth/login') await login(req, res);
        else if (p === '/api/auth/logout') await logout(req, res);
        else if (p === '/api/auth/change-password') await changePassword(req, res);
        else throw H.httpError(404, 'ไม่พบ');
    } catch (e) {
        if (!e.status) console.error('[auth] ' + e.message);
        if (!res.headersSent) H.sendJson(res, { ok: false, message: e.status ? e.message : 'เกิดข้อผิดพลาดภายในระบบ' }, e.status || 500);
    }
    return true;
}

module.exports = { init, handle, gate, userFrom, isPublic, hashPassword, verifyPassword, required };