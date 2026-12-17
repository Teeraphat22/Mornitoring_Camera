'use strict';
/*
 * Monitor CMS — backend (Node.js 18+, ไม่ต้องติดตั้งแพ็กเกจเพิ่ม)
 *
 * รัน:  node server.js     แล้วเปิด  http://localhost:<MONITOR_PORT>/Index.html
 *
 *  - เสิร์ฟหน้าเว็บ (Index.html, Node/, Uploads/ ...) จากโฟลเดอร์เดียวกับไฟล์นี้
 *  - GET /api/devices            → รายการ Raspberry Pi + สถานะล่าสุด (ตรวจเองเป็นระยะ)
 *  - GET /api/devices?refresh=1  → ตรวจสถานะใหม่ทันทีแล้วค่อยตอบ (ปุ่ม "รีเฟรชสถานะ")
 *  - GET /api/time               → เวลาจาก API เวลา (URL อยู่ในไฟล์ .env ชื่อ  time)
 *
 * รายการ IP / ผังอาคารอยู่ใน devices.json  (แก้ไฟล์แล้วระบบโหลดใหม่เองภายในไม่กี่วินาที)
 *
 * ไฟล์ .env (วางข้าง server.js) — อ่านเฉพาะ 3 ตัวนี้เท่านั้น:
 *    time=https://...        URL ของ API เวลา
 *    MONITOR_PORT=3000       พอร์ตที่ใช้รัน
 *    MONITOR_HOST=0.0.0.0    ที่อยู่ที่ผูกฟัง
 *
 * วิธีตรวจสถานะ: ลองเปิดการเชื่อมต่อ TCP ไปที่พอร์ตของเครื่อง (ค่าเริ่มต้น 22 = SSH)
 *    - เชื่อมต่อได้ หรือถูกปฏิเสธทันที (ECONNREFUSED)  → เครื่องเปิดอยู่  → online
 *      (ช้ากว่า SLOW_MS → warn)
 *    - หมดเวลา / ไม่พบเส้นทาง                           → offline
 *  ใส่ "port" ในอุปกรณ์แต่ละตัวใน devices.json ได้ ถ้าต้องการตรวจพอร์ตอื่น
 */
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
let inputApi;    // /api/information — หน้าเพิ่มข้อมูล (อัปโหลด/แก้ไข/ลบ) ไฟล์ input-api.js
try { inputApi = require('./input-api'); }
catch (e) {
    console.warn('[input] ใช้หน้าเพิ่มข้อมูลไม่ได้: ' + e.message);
    inputApi = { handle: async (req, res) => { res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, message: 'ยังไม่ได้ติดตั้ง input-api.js / db.js / mssql' })); return true; } };
}
let slidesApi;   // GET /api/slides (SQL Server) — ไฟล์ slides-api.js + db.js + npm install mssql
try { slidesApi = require('./slides-api'); }
catch (e) {
    console.warn('[slides] โหลด slides-api.js ไม่ได้ (' + e.message.split('\n')[0] + ') — /api/slides จะใช้ไม่ได้ แต่ส่วนอื่นทำงานปกติ');
    slidesApi = { handle: async () => false };
}

// ---------------------------------------------------------------- .env
// อ่านไฟล์ .env (โฟลเดอร์เดียวกับ server.js) เฉพาะ time, MONITOR_PORT, MONITOR_HOST, MONITOR_ADMIN_PASS
// ไม่อ่านจาก environment ของระบบ และไม่เขียนลง process.env  (ชื่อคีย์ไม่สนตัวพิมพ์เล็ก/ใหญ่)
const ENV = {};
(function loadEnv() {
    const file = path.join(__dirname, '.env');
    let text;
    try { text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); }
    catch (e) { console.warn('[env] ไม่พบไฟล์ ' + file + ' — จะใช้ค่าเริ่มต้น และ /api/time จะใช้ไม่ได้'); return; }
    const allowed = new Set(['time', 'monitor_port', 'monitor_host', 'monitor_admin_pass', 'monitor_debug', 'monitor_hide_path', 'monitor_pi_token', 'monitor_pi_port', 'monitor_require_login', 'monitor_session_hours', 'monitor_cookie_secure']);
    const skipped = [];
    text.split(/\r?\n/).forEach(line => {
        if (/^\s*#/.test(line)) return;
        const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*?)\s*$/);
        if (!m) return;
        const key = m[1].toLowerCase();
        if (!allowed.has(key)) { if (!/^monitor_db_/.test(key)) skipped.push(m[1]); return; }   // MONITOR_DB_* อ่านโดย db.js เอง ไม่ต้องเตือน
        let v = m[2];
        if (v.length >= 2 && ((v[0] === '"' && v.endsWith('"')) || (v[0] === "'" && v.endsWith("'")))) v = v.slice(1, -1);
        else v = v.replace(/\s+#.*$/, '');
        ENV[key] = v;
    });
    if (skipped.length) console.log('[env] ข้ามคีย์ใน .env ที่ระบบนี้ไม่ใช้: ' + skipped.join(', ') + '  (อ่านเฉพาะ time, MONITOR_PORT, MONITOR_HOST, MONITOR_ADMIN_PASS, MONITOR_DEBUG, MONITOR_HIDE_PATH, MONITOR_PI_TOKEN, MONITOR_PI_PORT, MONITOR_REQUIRE_LOGIN, MONITOR_SESSION_HOURS, MONITOR_COOKIE_SECURE)');
})();

// ---------------------------------------------------------------- พอร์ต / โฮสต์
function parsePort(v) {
    const t = String(v == null ? '' : v).trim();
    if (!/^\d+$/.test(t)) return null;
    const n = Number(t);
    return n >= 1 && n <= 65535 ? n : null;
}
const PORT_OK = parsePort(ENV.monitor_port);
if ((ENV.monitor_port || '').trim() !== '' && !PORT_OK) {
    console.warn('[server] MONITOR_PORT "' + ENV.monitor_port + '" ใช้ไม่ได้ (ต้องเป็นเลข 1–65535) — ใช้ 3000 แทน');
}
const PORT = PORT_OK || 3000;
const HOST_RAW = (ENV.monitor_host || '').trim();
const HOST = /^[A-Za-z0-9.:_-]+$/.test(HOST_RAW) ? HOST_RAW : '0.0.0.0';
if (HOST_RAW && HOST !== HOST_RAW) console.warn('[server] MONITOR_HOST "' + HOST_RAW + '" ใช้ไม่ได้ — ใช้ 0.0.0.0 แทน');

// ค่าคงที่อื่นๆ (ไม่อ่านจาก .env)
const ROOT = __dirname;
let kioskApi = null; try { kioskApi = require('./kiosk-api'); } catch (e) { console.warn('[kiosk] ไม่พบ kiosk-api.js — ปิดระบบผูกจอ Pi:', e.message); }
const DEVICES_FILE = path.join(ROOT, 'devices.json');
const CHECK_INTERVAL_MS = 30000;
const TIMEOUT_MS = 2000;
const SLOW_MS = 1000;
const DEFAULT_PROBE_PORT = 22;
const REFUSED_IS_ONLINE = true;   // ถูกปฏิเสธการเชื่อมต่อ (ECONNREFUSED) นับว่าเครื่องเปิดอยู่
const TZ = 'Asia/Bangkok';

// ---------------------------------------------------------------- config
let config = { name: '', subnet: '', layout: [], devices: [] };

function loadConfig() {
    try {
        const raw = JSON.parse(fs.readFileSync(DEVICES_FILE, 'utf8'));
        const seenIps = new Set();
        const devices = (Array.isArray(raw.devices) ? raw.devices : []).filter(d => {
            if (!d || net.isIP(String(d.ip)) === 0) { console.warn('[config] ข้ามอุปกรณ์ที่ IP ไม่ถูกต้อง:', d && d.ip); return false; }
            if (seenIps.has(d.ip)) { console.warn('[config] ข้ามอุปกรณ์ที่ IP ซ้ำ:', d.ip); return false; }   // หน้าเว็บใช้ IP เป็นตัวระบุอุปกรณ์
            seenIps.add(d.ip);
            return true;
        });
        config = {
            name: raw.name || '',
            subnet: raw.subnet || '',
            layout: Array.isArray(raw.layout) ? raw.layout : [],
            devices
        };
        console.log('[config] โหลด ' + devices.length + ' อุปกรณ์จาก ' + DEVICES_FILE);
    } catch (e) {
        if (e.code === 'ENOENT') {
            console.error('[config] ไม่พบไฟล์ ' + DEVICES_FILE);
            console.error('         → นำ devices.json ไปวางไว้โฟลเดอร์เดียวกับ server.js (ระหว่างนี้หน้า Node จะไม่มีรายการ IP)');
        } else {
            console.error('[config] อ่าน ' + DEVICES_FILE + ' ไม่ได้ (ใช้ค่าเดิมต่อ):', e.message);
        }
    }
}

// ---------------------------------------------------------------- ตรวจสถานะ
const state = new Map();            // ip -> { status, ms, lastSeen, checkedAt }
let running = null;
let lastCheckAt = null;

function probe(d) {
    return new Promise(resolve => {
        const port = Number(d.port) || DEFAULT_PROBE_PORT;
        const t0 = Date.now();
        let done = false;
        const sock = net.connect({ host: d.ip, port });
        const finish = ok => {
            if (done) return;
            done = true;
            sock.destroy();
            resolve({ ok, ms: Date.now() - t0 });
        };
        sock.setTimeout(TIMEOUT_MS);
        sock.once('connect', () => finish(true));
        sock.once('timeout', () => finish(false));
        // ถูกปฏิเสธการเชื่อมต่อ = เครื่องตอบกลับมา แปลว่าเปิดอยู่ แค่ไม่ได้เปิดพอร์ตนี้
        sock.once('error', err => finish(REFUSED_IS_ONLINE && err.code === 'ECONNREFUSED'));
    });
}

function checkAll() {
    if (running) return running;
    const devices = config.devices.slice();
    running = Promise.all(devices.map(async d => {
        const r = await probe(d);
        const now = new Date();
        const prev = state.get(d.ip) || {};
        state.set(d.ip, {
            status: !r.ok ? 'offline' : (r.ms > SLOW_MS ? 'warn' : 'online'),
            ms: r.ok ? r.ms : null,
            lastSeen: r.ok ? now : (prev.lastSeen || null),
            checkedAt: now
        });
    })).finally(() => {
        lastCheckAt = new Date();
        running = null;
    });
    return running;
}

const hmsFmt = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

function payload() {
    return {
        name: config.name,
        subnet: config.subnet,
        layout: config.layout,
        updatedAt: (lastCheckAt || new Date()).toISOString(),
        devices: config.devices.map(d => {
            const s = state.get(d.ip) || {};
            const pub = Object.assign({}, d);
            delete pub.port;
            return Object.assign(pub, {
                status: s.status || 'offline',
                ms: s.ms != null ? s.ms : null,
                seen: s.lastSeen ? hmsFmt.format(s.lastSeen) : null
            });
        })
    };
}

// ---------------------------------------------------------------- API เวลา
// ค่า  time  ใน .env = URL เต็มของ API เวลา (ฝั่ง backend เป็นคนเรียก — ไม่ส่ง URL/คีย์ไปที่หน้าเว็บ)
// GET /api/time → { ok, epoch (ms), now (ISO UTC), tz }  แคชไว้ 30 วินาที กันเรียก API ถี่เกินไป
const TIME_CACHE_MS = 30000;
const TIME_TIMEOUT_MS = 15000;
const TIME_STALE_MAX_MS = 60 * 60 * 1000;   // ถ้า API ล่ม ใช้เวลาที่เคยได้ (เดินต่อเอง) ได้ไม่เกิน 1 ชั่วโมง
const TIME_KEYS = ['datetime', 'dateTime', 'date_time', 'currentDateTime', 'current_time', 'utc_datetime', 'utcDateTime',
    'iso', 'iso8601', 'now', 'timestamp', 'unixtime', 'epoch', 'time', 'datetimeString'];
let timeCache = null;   // { epoch, at }

function httpError(status, message) { const e = new Error(message); e.status = status; return e; }

function apiErrorDetail(text) {
    let body;
    try { body = JSON.parse(text); } catch (e) { return ''; }
    if (!body || typeof body !== 'object') return '';

    const levels = [body, body.error, body.errors, body.detail].filter(o => o && typeof o === 'object');
    for (const level of levels) {
        for (const key of ['message', 'detail', 'title', 'error_description', 'description', 'error']) {
            if (typeof level[key] !== 'string') continue;
            return level[key]
                .replace(/https?:\/\/\S+/gi, '[URL]')
                .replace(/\b(api[\s_-]?key|access[\s_-]?token|token|secret|authorization)\b\s*[:=]\s*[^,\s&]+/gi, '$1=[redacted]')
                .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
                .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[redacted]')
                .replace(/[\r\n\t]+/g, ' ')
                .trim()
                .slice(0, 200);
        }
    }
    return '';
}

function parseTimeValue(v) {
    if (typeof v === 'string' && /^\d+(\.\d+)?$/.test(v.trim())) v = Number(v);
    if (typeof v === 'number' && isFinite(v)) return v < 1e11 ? Math.round(v * 1000) : Math.round(v);   // วินาที หรือ มิลลิวินาที
    if (typeof v !== 'string') return null;
    let str = v.trim();
    if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(str)) return null;
    str = str.replace(' ', 'T');
    if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(str)) str += '+07:00';            // ไม่มีโซนเวลา → ถือเป็นเวลาไทย
    const t = Date.parse(str);
    return isNaN(t) ? null : t;
}

function extractEpoch(body) {
    if (body == null) return null;
    if (typeof body !== 'object') return parseTimeValue(body);
    const levels = [body, body.data, body.result, body.response].filter(o => o && typeof o === 'object');
    for (const o of levels) {
        for (const k of TIME_KEYS) {
            if (o[k] !== undefined) { const t = parseTimeValue(o[k]); if (t != null) return t; }
        }
    }
    for (const o of levels) {                                            // ไม่เจอชื่อคีย์ที่รู้จัก → หาค่าที่หน้าตาเป็นวันที่-เวลา
        for (const k of Object.keys(o)) { const t = typeof o[k] === 'string' ? parseTimeValue(o[k]) : null; if (t != null) return t; }
    }
    return null;
}

async function getTimeEpoch() {
    const url = (ENV.time || '').trim();
    if (!url) throw httpError(503, 'ยังไม่ได้ตั้งค่า time ใน .env');
    if (!/^https?:\/\//i.test(url)) throw httpError(503, 'ค่า time ใน .env ต้องเป็น URL เต็ม (ขึ้นต้นด้วย http:// หรือ https://)');
    if (timeCache && Date.now() - timeCache.at < TIME_CACHE_MS) return timeCache.epoch + (Date.now() - timeCache.at);

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIME_TIMEOUT_MS);
    try {
        const r = await fetch(url, {
            signal: ctrl.signal,
            headers: { Accept: 'application/json, text/plain, */*', 'User-Agent': 'Mozilla/5.0 (compatible; MonitorCMS/1.1)' }
        });
        const text = await r.text();
        if (!r.ok) {
            let shown = url;
            try { const u = new URL(url); shown = u.origin + u.pathname + (u.search ? '?…' : ''); } catch (e) { /* ใช้ค่าเดิม */ }
            console.error('[time] HTTP ' + r.status + ' จาก ' + shown + ' — เนื้อหา: ' + text.replace(/\s+/g, ' ').slice(0, 300));
            const detail = apiErrorDetail(text);
            throw httpError(502, 'API เวลาตอบกลับ HTTP ' + r.status + (detail ? ': ' + detail : ''));
        }
        const at = Date.now();
        let body; try { body = JSON.parse(text); } catch (e) { body = text.trim(); }
        const epoch = extractEpoch(body);
        if (epoch == null) {
            console.error('[time] อ่านเวลาจากคำตอบของ API ไม่ได้ — คีย์ที่พบ: ' + (body && typeof body === 'object' ? Object.keys(body).join(', ') : '(ข้อความล้วน)'));
            throw httpError(502, 'อ่านเวลาจากคำตอบของ API ไม่ได้ (รูปแบบไม่รู้จัก)');
        }
        timeCache = { epoch, at };
        return epoch;
    } catch (e) {
        const err = e.status ? e : httpError(502, e.name === 'AbortError' ? 'API เวลาไม่ตอบภายใน ' + TIME_TIMEOUT_MS / 1000 + ' วินาที' : 'เชื่อมต่อ API เวลาไม่ได้');
        if (!e.status) console.error('[time] ' + err.message + ' (' + (e.cause && e.cause.code || e.message) + ')');
        if (err.status === 502 && timeCache && Date.now() - timeCache.at < TIME_STALE_MAX_MS) return timeCache.epoch + (Date.now() - timeCache.at);
        throw err;
    } finally { clearTimeout(timer); }
}

// ---------------------------------------------------------------- ค้นหา Raspberry Pi จริงในเครือข่าย
// วิธีทำงาน: (1) ยิง TCP ไปทุก IP ในวงเครือข่ายเพื่อให้เครื่องระบบเรียนรู้ MAC (ตาราง ARP)
//            (2) อ่านตาราง ARP  (3) เลือกเฉพาะ MAC ที่ขึ้นต้นด้วยรหัสของ Raspberry Pi Foundation
// ข้อกำหนด: server.js ต้องรันบนเครื่องที่อยู่วง LAN เดียวกับ Pi (รันใน Docker/WSL มักมองไม่เห็น)
// GET /api/scan            → ผลสแกนล่าสุด (แคช 60 วินาที)
// GET /api/scan?refresh=1  → สแกนใหม่ทันที
const PI_OUIS = new Set(['b8:27:eb', 'dc:a6:32', 'e4:5f:01', 'd8:3a:dd', '28:cd:c1', '2c:cf:67']);   // เพิ่มรหัสใหม่ได้ที่นี่
const SCAN_CACHE_MS = 60000;
const SCAN_CONCURRENCY = 64;
const SCAN_PROBE_MS = 700;
let scanCache = null;     // { at, data }
let scanRunning = null;

function ipToInt(ip) { return ip.split('.').reduce((a, o) => a * 256 + Number(o), 0); }
function intToIp(n) { return [Math.floor(n / 16777216) % 256, Math.floor(n / 65536) % 256, Math.floor(n / 256) % 256, n % 256].join('.'); }

// หาช่วง IP ที่จะสแกน: ใช้ "subnet" ใน devices.json ถ้าเป็น CIDR (/22–/30) ไม่งั้นใช้ /24 ของการ์ดเครือข่ายเครื่องนี้
function scanRange() {
    let base = null, bits = 24;
    const m = String(config.subnet || '').match(/^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/);
    if (m && net.isIPv4(m[1]) && Number(m[2]) >= 22 && Number(m[2]) <= 30) {
        base = ipToInt(m[1]); bits = Number(m[2]);
    } else {
        const priv = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;
        let first = null;
        for (const list of Object.values(os.networkInterfaces())) {
            for (const i of list || []) {
                if ((i.family === 'IPv4' || i.family === 4) && !i.internal) {
                    if (priv.test(i.address)) { base = ipToInt(i.address); break; }
                    if (!first) first = i.address;
                }
            }
            if (base !== null) break;
        }
        if (base === null && first) base = ipToInt(first);
    }
    if (base === null) return null;
    const size = Math.pow(2, 32 - bits);
    const start = Math.floor(base / size) * size;
    const ips = [];
    for (let n = start + 1; n < start + size - 1; n++) ips.push(intToIp(n));
    return { cidr: intToIp(start) + '/' + bits, start, end: start + size - 1, ips };
}

// ยิง TCP พอร์ต 22 → 'open' | 'refused' | 'none'  (ได้คำตอบกลับ = เครื่องมีตัวตน และ MAC จะเข้าตาราง ARP)
function probeHost(ip) {
    return new Promise(resolve => {
        let done = false;
        const s = net.connect({ host: ip, port: 22 });
        const fin = r => { if (done) return; done = true; s.destroy(); resolve(r); };
        s.setTimeout(SCAN_PROBE_MS);
        s.once('connect', () => fin('open'));
        s.once('timeout', () => fin('none'));
        s.once('error', e => fin(e.code === 'ECONNREFUSED' ? 'refused' : 'none'));
    });
}

async function runPool(items, limit, fn) {
    const out = new Array(items.length);
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (i < items.length) { const k = i++; out[k] = await fn(items[k]); }
    }));
    return out;
}

function parseArp(text) {
    const map = new Map();
    String(text).split(/\r?\n/).forEach(line => {
        const m = line.match(/(\d{1,3}(?:\.\d{1,3}){3})[^\d].*?((?:[0-9a-f]{1,2}[:-]){5}[0-9a-f]{1,2})/i);
        if (!m) return;
        const mac = m[2].toLowerCase().split(/[:-]/).map(x => x.padStart(2, '0')).join(':');
        if (mac === '00:00:00:00:00:00' || mac === 'ff:ff:ff:ff:ff:ff') return;
        map.set(m[1], mac);
    });
    return map;
}

function readArp() {
    return new Promise(resolve => {
        if (process.platform === 'linux') {
            try { return resolve(parseArp(fs.readFileSync('/proc/net/arp', 'utf8'))); } catch (e) { /* ลองคำสั่ง arp ต่อ */ }
        }
        execFile('arp', ['-a'], { timeout: 5000, windowsHide: true }, (err, out) => resolve(parseArp(out || '')));
    });
}

async function scanPis() {
    const range = scanRange();
    if (!range) throw httpError(500, 'หาวงเครือข่ายของเครื่องนี้ไม่เจอ (เครื่องที่รัน server.js ต้องต่อ LAN) หรือกำหนด "subnet" เช่น "192.168.1.0/24" ใน devices.json');
    const t0 = Date.now();
    const results = await runPool(range.ips, SCAN_CONCURRENCY, probeHost);
    const ssh = new Set();
    range.ips.forEach((ip, k) => { if (results[k] === 'open') ssh.add(ip); });

    const arp = await readArp();
    const known = new Map(config.devices.map(d => [d.ip, d]));
    const found = [];
    arp.forEach((mac, ip) => {
        const n = ipToInt(ip);
        if (n < range.start || n > range.end || !PI_OUIS.has(mac.slice(0, 8))) return;
        const k = known.get(ip);
        found.push({ ip, mac, ssh: ssh.has(ip), known: !!k, name: (k && k.name) || null });
    });
    found.sort((a, b) => ipToInt(a.ip) - ipToInt(b.ip));
    const foundIps = new Set(found.map(f => f.ip));
    const missing = config.devices.filter(d => !foundIps.has(d.ip)).map(d => ({ ip: d.ip, name: d.name || null }));
    return { subnet: range.cidr, hosts: range.ips.length, tookMs: Date.now() - t0, scannedAt: new Date().toISOString(), found, missing };
}

async function getScan(force) {
    if (!force && scanCache && Date.now() - scanCache.at < SCAN_CACHE_MS) return scanCache.data;
    if (!scanRunning) {
        scanRunning = scanPis().then(data => { scanCache = { at: Date.now(), data }; return data; })
            .finally(() => { scanRunning = null; });
    }
    return scanRunning;
}

// ---------------------------------------------------------------- HTTP
const MIME = {
    '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
    '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
    '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.aac': 'audio/aac', '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8'
};
// ไฟล์ที่ห้ามเสิร์ฟ (อยู่ที่รากโฟลเดอร์)
let authApi = null;
try { authApi = require('./auth-api'); } catch (e) { console.warn('[auth] ไม่พบ auth-api.js — ปิดระบบล็อกอิน'); }
const PRIVATE = new Set(['server.js', 'kiosk-api.js', 'slides-api.js', 'input-api.js', 'auth-api.js', 'create-user.js', 'schema.sql', 'db.js', 'devices.json', 'package.json', 'package-lock.json']);

// ---------------------------------------------------------------- ปุ่มแฮมเบอร์เกอร์ (ฝังให้ทุกหน้า .html อัตโนมัติ)
// ฟังก์ชันนี้ถูกแปลงเป็นข้อความแล้วแทรกก่อน </body> ของทุกหน้า HTML ที่เสิร์ฟ — ไม่ต้องแก้ไฟล์ HTML และไม่ต้องมีไฟล์ .js แยก
// จอกว้าง: กดปุ่มเพื่อซ่อน/แสดงเมนู (จำสถานะไว้)  |  จอเล็ก (<= 760px): เมนูเลื่อนออกมาทับหน้า กดพื้นที่ว่าง/Esc/เลือกเมนูเพื่อปิด
// ทำงานเมื่อหน้ามี .sidebar เท่านั้น (ถ้ามี .topbar และ h1 จะวางปุ่มไว้หน้าหัวข้อ)
function clientSidebarToggle() {
    if (window.__sidebarToggleLoaded) return;
    window.__sidebarToggleLoaded = true;
    var KEY = 'monitor.sidebar.collapsed';
    var CSS = [
        '.nav-toggle{width:40px;height:40px;flex:none;display:inline-flex;align-items:center;justify-content:center;border:1px solid var(--border,#e6e9f0);border-radius:8px;background:#fff;color:var(--text,#1b2437);cursor:pointer;padding:0}',
        '.nav-toggle:hover{background:var(--blue-soft,#eef3ff)}',
        '.nav-toggle:focus-visible{outline:2px solid var(--blue,#2d5af0);outline-offset:2px}',
        '.nav-toggle svg{width:20px;height:20px;stroke:currentColor;fill:none;stroke-width:2;stroke-linecap:round}',
        '.brand-icon{width:36px;height:36px;flex:none;border-radius:0;background:transparent}',
        '.brand-icon img{display:block;width:100%;height:100%;object-fit:contain;border-radius:50%}',
        '.sidebar-head{display:flex;align-items:center;gap:4px;flex:none}',
        '.sidebar-head .brand{flex:1;min-width:0;padding:0 2px;gap:6px;font-size:14px}',
        '.sidebar .nav-toggle{width:34px;height:34px;border:0;background:transparent;color:#aab5cb}',
        '.sidebar .nav-toggle:hover{background:rgba(255,255,255,.08);color:#fff}',
        '.nav-left{display:flex;align-items:center;gap:12px;min-width:0}',
        '.app{transition:grid-template-columns .22s ease}',
        '.sidebar{transition:opacity .22s ease,padding .22s ease,visibility 0s}',
        '.nav-open-btn{display:none}',
        'body.sidebar-collapsed .nav-open-btn{display:inline-flex}',
        '.nav-toggle.floating{position:fixed;top:14px;left:14px;z-index:80}',
        '.nav-backdrop{display:none}',
        '@media (min-width:761px){',
        'body.sidebar-collapsed .app{grid-template-columns:0 minmax(0,1fr) !important}',
        'body.sidebar-collapsed .sidebar{min-width:0;padding-left:0;padding-right:0;opacity:0;visibility:hidden;overflow:hidden;pointer-events:none;transition:opacity .22s ease,padding .22s ease,visibility 0s linear .22s}',
        '}',
        '@media (max-width:760px){',
        '.sidebar{display:flex !important;position:fixed !important;top:0;left:0;bottom:0;height:100vh !important;width:250px;z-index:100;transform:translateX(-100%);transition:transform .22s ease;overflow-y:auto}',
        'body.sidebar-open .sidebar{transform:none;box-shadow:0 0 40px rgba(15,26,54,.35)}',
        '.nav-backdrop{display:block;position:fixed;top:0;right:0;bottom:0;left:0;background:rgba(15,26,54,.45);z-index:90;opacity:0;pointer-events:none;transition:opacity .22s}',
        'body.sidebar-open .nav-backdrop{opacity:1;pointer-events:auto}',
        '.nav-open-btn{display:inline-flex}',
        'body.sidebar-open .nav-open-btn{display:none}',
        'body.sidebar-open{overflow:hidden}',
        '}',
        '@media (prefers-reduced-motion:reduce){.app,.sidebar,.nav-backdrop{transition:none !important}}'
    ].join('\n');
    function init() {
        var sidebar = document.querySelector('.sidebar');
        if (!sidebar) return;
        if (!sidebar.id) sidebar.id = 'site-sidebar';
        var style = document.createElement('style');
        style.textContent = CSS;
        document.head.appendChild(style);
        var mq = window.matchMedia('(max-width: 760px)');
        var body = document.body;
        function makeBtn(label) {
            var button = document.createElement('button');
            button.type = 'button';
            button.className = 'nav-toggle';
            button.setAttribute('aria-label', label);
            button.setAttribute('aria-controls', sidebar.id);
            button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16"/></svg>';
            return button;
        }
        var closeBtn = makeBtn('ซ่อนเมนู');
        var sidebarHead = document.createElement('div');
        sidebarHead.className = 'sidebar-head';
        var brand = sidebar.querySelector('.brand');
        if (brand && brand.parentNode === sidebar) {
            sidebar.insertBefore(sidebarHead, brand);
            sidebarHead.appendChild(closeBtn);
            sidebarHead.appendChild(brand);
        } else {
            sidebar.insertBefore(sidebarHead, sidebar.firstChild);
            sidebarHead.appendChild(closeBtn);
        }

        var openBtn = makeBtn('เปิดเมนู');
        openBtn.classList.add('nav-open-btn');
        var topbar = document.querySelector('.topbar');
        var h1 = topbar && topbar.querySelector('h1');
        if (topbar && h1 && h1.parentNode === topbar) {
            var group = document.createElement('div');
            group.className = 'nav-left';
            topbar.insertBefore(group, h1);
            group.appendChild(openBtn);
            group.appendChild(h1);
        } else if (topbar) {
            topbar.insertBefore(openBtn, topbar.firstChild);
        } else {
            openBtn.classList.add('floating');
            body.appendChild(openBtn);
        }
        var backdrop = document.createElement('div');
        backdrop.className = 'nav-backdrop';
        body.appendChild(backdrop);
        try { if (localStorage.getItem(KEY) === '1') body.classList.add('sidebar-collapsed'); } catch (e) { /* ข้าม */ }
        function sync() {
            var open = mq.matches ? body.classList.contains('sidebar-open') : !body.classList.contains('sidebar-collapsed');
            closeBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
            openBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
        }
        function closeDrawer() { body.classList.remove('sidebar-open'); sync(); }
        function toggle() {
            if (mq.matches) {
                body.classList.toggle('sidebar-open');
            } else {
                var collapsed = body.classList.toggle('sidebar-collapsed');
                try { localStorage.setItem(KEY, collapsed ? '1' : '0'); } catch (e) { /* ข้าม */ }
            }
            sync();
        }
        closeBtn.addEventListener('click', toggle);
        openBtn.addEventListener('click', toggle);
        backdrop.addEventListener('click', closeDrawer);
        document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && body.classList.contains('sidebar-open')) closeDrawer(); });
        sidebar.addEventListener('click', function (e) { if (mq.matches && e.target.closest && e.target.closest('a')) closeDrawer(); });
        var onChange = function () { body.classList.remove('sidebar-open'); sync(); };
        if (mq.addEventListener) mq.addEventListener('change', onChange); else if (mq.addListener) mq.addListener(onChange);
        sync();
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
}
// สคริปต์ฝั่งหน้าเว็บ: (1) เติมเมนู "จัดการจอ Pi" ลง Sidebar ของทุกหน้า (ก๊อปสไตล์จากลิงก์ Node จึงหน้าตาเหมือนกัน)
// (2) เปลี่ยนหน้าแบบไม่กะพริบ: คลิกลิงก์ภายในเว็บ → ให้ shell (หน้า /) โหลดหน้าใหม่ใน iframe ที่ซ่อนอยู่ก่อน เสร็จแล้วค่อยสลับ
function clientNavHook() {
    if (window.__navHookLoaded) return;
    window.__navHookLoaded = true;
    try {
        var sb = document.querySelector('.sidebar');
        if (sb && !sb.querySelector('a[href="/kiosk"]')) {
            var links = [].slice.call(sb.querySelectorAll('nav a[href], .nav a[href]'));
            if (!links.length) links = [].slice.call(sb.querySelectorAll('a[href]'));
            var ref = null;
            links.forEach(function (l) { if (/Node\.html$/i.test(l.getAttribute('href') || '')) ref = l; });
            if (!ref && links.length) ref = links[links.length - 1];
            if (ref) {
                var c = ref.cloneNode(true);
                c.setAttribute('href', '/kiosk');
                c.classList.remove('active'); c.removeAttribute('aria-current');
                var w = document.createTreeWalker(c, NodeFilter.SHOW_TEXT), n, first = true, nodes = [];
                while ((n = w.nextNode())) if (n.nodeValue.trim()) nodes.push(n);
                if (nodes.length) { nodes.forEach(function (t, k) { t.nodeValue = k === 0 ? 'จัดการจอ Pi' : ''; }); }
                else c.appendChild(document.createTextNode('จัดการจอ Pi'));
                ref.parentNode.insertBefore(c, ref.nextSibling);
            }
        }
    } catch (e) { /* ไม่ให้กระทบหน้าเดิม */ }
    document.addEventListener('click', function (e) {
        if (e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
        if (!a || (a.target && a.target !== '_self') || a.hasAttribute('download')) return;
        var u; try { u = new URL(a.href, location.href); } catch (x) { return; }
        if (u.origin !== location.origin || (u.pathname === location.pathname && u.search === location.search)) return;
        if (/\.(pdf|zip|png|jpe?g|gif|webp|mp4|mp3|m4a|wav)$/i.test(u.pathname)) return;
        if (!window.parent || window.parent === window || typeof window.parent.__nav !== 'function') return;
        e.preventDefault();
        window.parent.__nav(u.pathname + u.search + u.hash);
    }, false);
    // การเปลี่ยนหน้าที่เกิดจากสคริปต์ของหน้าเอง (location.href = ..., location.assign) ก็ส่งผ่าน shell เหมือนกัน (Chrome/Edge 102+)
    try {
        if (window.navigation && window.parent && window.parent !== window) {
            window.navigation.addEventListener('navigate', function (e) {
                if (!e.cancelable || e.hashChange || e.formData || e.downloadRequest || e.navigationType === 'reload' || e.navigationType === 'traverse') return;
                if (typeof window.parent.__nav !== 'function') return;
                var u; try { u = new URL(e.destination.url); } catch (x) { return; }
                if (u.origin !== location.origin || (u.pathname === location.pathname && u.search === location.search)) return;
                if (/\.(pdf|zip|png|jpe?g|gif|webp|mp4|mp3|m4a|wav)$/i.test(u.pathname)) return;
                e.preventDefault();
                window.parent.__nav(u.pathname + u.search + u.hash);
            });
        }
    } catch (e) { /* เบราว์เซอร์ไม่รองรับ → ใช้ตัวดักการคลิกอย่างเดียว */ }
}
function clientPwEye() {
    // ช่องรหัสผ่านทุกช่อง: เพิ่มปุ่มรูปตา กดแล้วแสดง/ซ่อนรหัส
    var EYE = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
    var OFF = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3l18 18"/><path d="M10.6 5.1A10.5 10.5 0 0112 5c6.4 0 10 7 10 7a17 17 0 01-3.2 4.1M6.5 6.6A17 17 0 002 12s3.6 7 10 7a10 10 0 004.3-1"/><path d="M9.9 9.9a3 3 0 004.2 4.2"/></svg>';
    function wire(inp) {
        if (inp.__eye) return;
        inp.__eye = true;
        var host = inp.parentElement;
        if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
        var b = document.createElement('button');
        b.type = 'button'; b.tabIndex = 0;
        b.setAttribute('aria-label', 'แสดงรหัส'); b.title = 'แสดง/ซ่อนรหัส';
        b.style.cssText = 'position:absolute;z-index:3;width:30px;height:30px;padding:0;margin:0;border:0;background:transparent;color:#6b7589;cursor:pointer;display:flex;align-items:center;justify-content:center;border-radius:6px';
        b.innerHTML = EYE;
        inp.style.paddingRight = '38px';
        function place() {
            if (!inp.offsetWidth) return;
            b.style.top = (inp.offsetTop + (inp.offsetHeight - 30) / 2) + 'px';
            b.style.left = (inp.offsetLeft + inp.offsetWidth - 34) + 'px';
        }
        b.addEventListener('mousedown', function (e) { e.preventDefault(); });   // ไม่ให้ช่องกรอกเสียโฟกัส
        b.addEventListener('click', function () {
            var show = inp.type === 'password';
            inp.type = show ? 'text' : 'password';
            b.innerHTML = show ? OFF : EYE;
            b.setAttribute('aria-label', show ? 'ซ่อนรหัส' : 'แสดงรหัส');
        });
        inp.insertAdjacentElement('afterend', b);
        place();
        window.addEventListener('resize', place);
        if (window.ResizeObserver) new ResizeObserver(place).observe(inp);
    }
    try { Array.prototype.forEach.call(document.querySelectorAll('input[type="password"]'), wire); } catch (e) {}
}
function clientAuthChip() {
    // แสดงชื่อผู้ใช้ที่ล็อกอินอยู่ + ปุ่มออกจากระบบ ท้าย Sidebar (ไม่แสดงถ้ายังไม่ล็อกอิน)
    try {
        var sb = document.querySelector('.sidebar');
        if (!sb || window.__authChip || /^\/login/i.test(location.pathname)) return;
        window.__authChip = true;
        fetch('/api/auth/me', { cache: 'no-store', credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (j) {
            if (!j || !j.user) return;
            var box = document.createElement('div');
            box.style.cssText = 'margin:12px 0 0;padding:10px 12px;border-radius:10px;background:rgba(255,255,255,.06);color:#c9d3e8;font-size:12px;display:flex;align-items:center;gap:8px;justify-content:space-between';
            var nm = document.createElement('span');
            nm.style.cssText = 'min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
            nm.textContent = j.user.display_name || j.user.username; nm.title = j.user.username + ' (' + j.user.role + ')';
            var out = document.createElement('button');
            out.type = 'button'; out.textContent = 'ออก'; out.title = 'ออกจากระบบ';
            out.style.cssText = 'flex:none;border:1px solid rgba(255,255,255,.25);background:transparent;color:#fff;border-radius:6px;padding:3px 10px;font:inherit;font-size:12px;cursor:pointer';
            out.onclick = function () {
                out.disabled = true;
                fetch('/api/auth/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: '{}' })
                    .then(function () { (window.top || window).location.href = '/Login.html'; });
            };
            box.appendChild(nm); box.appendChild(out);
            (sb.querySelector('.sidebar-bottom') || sb).appendChild(box);
        }).catch(function () {});
    } catch (e) {}
}
function clientSidebarAnim() {
    // แถบสีน้ำเงินของเมนูที่เลือกอยู่ "เลื่อน" จากตำแหน่งเมนูของหน้าก่อนหน้า มายังเมนูของหน้านี้
    try {
        var act = document.querySelector('.sidebar a.active');
        if (!act || window.__sbAnim) return;
        window.__sbAnim = true;
        var nav = act.parentElement;
        if (getComputedStyle(nav).position === 'static') nav.style.position = 'relative';
        var cs = getComputedStyle(act);
        var pill = document.createElement('div');
        pill.setAttribute('aria-hidden', 'true');
        pill.style.cssText = 'position:absolute;pointer-events:none;z-index:0;background:' + cs.backgroundColor + ';border-radius:' + cs.borderRadius + ';box-shadow:' + cs.boxShadow + ';will-change:transform';
        var st = document.createElement('style');
        st.textContent = '.sidebar a.active{background:transparent!important;box-shadow:none!important;position:relative;z-index:1}';
        document.head.appendChild(st);
        nav.insertBefore(pill, nav.firstChild);
        function place() {
            pill.style.top = act.offsetTop + 'px'; pill.style.left = act.offsetLeft + 'px';
            pill.style.width = act.offsetWidth + 'px'; pill.style.height = act.offsetHeight + 'px';
        }
        place();
        window.addEventListener('resize', place);
        if (window.ResizeObserver) new ResizeObserver(place).observe(act);
        var prev = null;
        try { prev = JSON.parse(sessionStorage.getItem('sbPill') || 'null'); sessionStorage.setItem('sbPill', JSON.stringify({ top: act.offsetTop, key: act.getAttribute('href') })); } catch (e) {}
        var reduce = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
        var dy = prev && typeof prev.top === 'number' ? prev.top - act.offsetTop : 0;
        if (reduce || !dy) { window.__sbIn = function () {}; return; }
        pill.style.transform = 'translateY(' + dy + 'px)';
        var started = false;
        window.__sbIn = function () {
            if (started) return; started = true;
            pill.getBoundingClientRect();
            pill.style.transition = 'transform .38s cubic-bezier(.3,.8,.25,1)';
            pill.style.transform = 'none';
        };
        var swapping = false;
        try { swapping = window.parent !== window && !!window.parent.__isSwapping && window.parent.__isSwapping(); } catch (e) {}
        if (swapping) setTimeout(window.__sbIn, 4000); else requestAnimationFrame(function () { requestAnimationFrame(window.__sbIn); });
    } catch (e) {}
}
const PW_EYE = '<script>(' + clientPwEye.toString() + ')();</script>\n';
const AUTH_CHIP = '<script>(' + clientAuthChip.toString() + ')();</script>\n';
const SB_ANIM = '<script>(' + clientSidebarAnim.toString() + ')();</script>\n';
const NAV_HOOK = '<script>(' + clientNavHook.toString() + ')();</script>\n';
const SIDEBAR_SNIPPET = '<script>(' + clientSidebarToggle.toString() + ')();</script>\n';

// ชื่อบนแท็บเบราว์เซอร์ — ใช้ชื่อเดียวกันทุกหน้า ไม่เปลี่ยนตามหน้า (แก้ข้อความตรงนี้ได้)
const TAB_TITLE = 'Monitor CMS';
const TITLE_LOCK = '<script>(function(){var T=' + JSON.stringify(TAB_TITLE) + ';try{Object.defineProperty(document,"title",{get:function(){return T;},set:function(){}});}catch(e){}})();</script>\n';

// ฟอนต์ของทุกหน้า: Prompt (โหลดจาก Google Fonts) — เปลี่ยนชื่อฟอนต์ได้ที่ FONT_NAME / FONT_WEIGHTS
// ข้อยกเว้น: ตัวเลขนาฬิกาแบบ 7 ส่วน (Seven Segment) ยังคงเป็นฟอนต์เดิม
const FONT_NAME = 'Prompt';
const FONT_WEIGHTS = '300;400;500;600;700';
const FONT_HEAD =
    '<link rel="preconnect" href="https://fonts.googleapis.com">\n' +
    '<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>\n' +
    '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=' + FONT_NAME + ':wght@' + FONT_WEIGHTS + '&display=swap">\n' +
    '<style id="app-font">*,*::before,*::after{font-family:"' + FONT_NAME + '","Noto Sans Thai","Segoe UI",Tahoma,sans-serif !important}' +
    '#clock-time-row,#clock-time-row *,#slide-clock,#digital-clock-small,#digital-clock-small *{font-family:"Seven Segment",sans-serif !important}</style>\n';

function injectBranding(html) {
    const titleTag = '<title>' + TAB_TITLE + '</title>';
    html = /<title[\s>]/i.test(html) ? html.replace(/<title[^>]*>[\s\S]*?<\/title>/i, titleTag) : html.replace(/<\/head>/i, titleTag + '\n</head>');
    html = html.replace(/<span class="brand-icon">[\s\S]*?<\/span>/gi,
        '<span class="brand-icon"><img src="/Logo_Monitor.png?v=2" alt="Monitor"></span>');
    const favicon = '<link rel="icon" type="image/png" href="/Logo_Monitor.png?v=2">';
    if (/<link\s+rel=["']icon["'][^>]*>/i.test(html)) {
        html = html.replace(/<link\s+rel=["']icon["'][^>]*>/i, favicon);
    } else {
        html = html.replace(/<\/head>/i, favicon + '\n</head>');
    }
    // ลิงก์เมนู "คู่มือการใช้งาน" (ที่เดิมเป็น href="#") ชี้ไปหน้าคู่มือให้ทุกหน้าอัตโนมัติ
    html = html.replace(/<a href="#"([^>]*)>((?:(?!<\/a>)[\s\S])*?คู่มือการใช้งาน\s*)<\/a>/g, '<a href="/manual"$1>$2</a>');
    html = /<\/head>/i.test(html) ? html.replace(/<\/head>/i, FONT_HEAD + '</head>') : FONT_HEAD + html;   // ท้าย <head> เพื่อให้ทับสไตล์ของหน้า
    return html;
}

// ซ่อน path: หน้า CMS (มีแถบเมนูข้าง) ที่ถูกเปิดตรง ๆ จะจำหน้านั้นไว้แล้วเด้งไป "/" ซึ่งเป็นหน้ากรอบ (iframe) แถบที่อยู่จึงเป็น "/" ตลอด
// หน้าสไลด์ของจอ Pi ไม่มีแถบเมนู จึงไม่ถูกครอบ
const HIDE_PATH = ENV.monitor_hide_path === '1'; // ค่าเริ่มต้น: แสดง path จริงบนแถบ URL (ตั้ง MONITOR_HIDE_PATH=1 ใน .env ถ้าอยากซ่อน)
const FRAME_GUARD = '<script>(function(){if(window.top!==window)return;try{sessionStorage.setItem("cms_page",location.pathname+location.search);}catch(e){}location.replace("/");})();</script>\n';
const SHELL_HTML = '<!doctype html>\n<html lang="th"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>' + TAB_TITLE + '</title><link rel="icon" type="image/png" href="/Logo_Monitor.png?v=2">' +
    '<style>html,body{margin:0;height:100%;overflow:hidden;background:#f4f6fb}iframe{position:fixed;inset:0;width:100%;height:100%;border:0}</style></head>' +
    '<body><iframe id="f" title="' + TAB_TITLE + '"></iframe><script>(function(){var cur=document.getElementById("f"),busy=null,p="/Index.html";window.__isSwapping=function(){return !!busy;};' +
    'try{var s=sessionStorage.getItem("cms_page");if(s&&/^\\/[^\\/\\\\]/.test(s))p=s;}catch(e){}' +
    'function rec(fr){try{var l=fr.contentWindow.location;sessionStorage.setItem("cms_page",l.pathname+l.search);}catch(e){}}' +
    'cur.addEventListener("load",function(){rec(cur);});cur.src=p;' +
    // เปลี่ยนหน้า: โหลดหน้าใหม่ใน iframe ที่วางไว้ "ใต้" หน้าเดิม แล้วสลับทันทีที่หน้าใหม่อ่านเสร็จและวาดภาพแล้ว (ไม่รอรูป/ฟอนต์ออนไลน์ที่อาจช้า) → ไม่กะพริบและไม่หน่วง
    'window.__nav=function(u){if(busy&&busy.__u===u)return;if(busy){busy.remove();busy=null;}var n=document.createElement("iframe"),done=false;n.title=cur.title;n.__u=u;busy=n;' +
    'function go(){if(done||!n.parentNode)return;done=true;var o=cur;cur=n;busy=null;rec(n);try{n.contentWindow.__sbIn&&n.contentWindow.__sbIn();}catch(e){}setTimeout(function(){o.remove();},300);}' +
    'function ready(){if(done||!n.parentNode)return;var d;try{d=n.contentDocument;}catch(e){return go();}' +
    'if(!d||d.URL==="about:blank"||d.readyState==="loading"||!d.body){setTimeout(ready,40);return;}' +
    'var w=n.contentWindow,P=[];var L=[].slice.call(d.querySelectorAll("link[rel~=stylesheet]")).filter(function(l){return !l.sheet;});if(L.length)P.push(Promise.race([Promise.all(L.map(function(l){return new Promise(function(r){l.addEventListener("load",r);l.addEventListener("error",r);});})),new Promise(function(r){setTimeout(r,1500);})]));if(d.fonts&&d.fonts.status==="loading")P.push(Promise.race([d.fonts.ready,new Promise(function(r){setTimeout(r,700);})]));' +
    'Promise.all(P).then(function(){w.requestAnimationFrame(function(){w.requestAnimationFrame(go);});},go);}' +
    'n.addEventListener("load",function(){if(done)rec(n);else ready();});setTimeout(go,10000);document.body.insertBefore(n,cur);n.src=u;setTimeout(ready,40);};' +
    '})();</script></body></html>';
function injectSidebar(html) {
    const framed = /<aside[^>]*class=["'][^"']*\bsidebar\b/i.test(html);
    html = injectBranding(html);
    if (framed && HIDE_PATH) html = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, m => m + '\n' + FRAME_GUARD) : FRAME_GUARD + html;
    const i = html.toLowerCase().lastIndexOf('</body>');
    const snip = TITLE_LOCK + SIDEBAR_SNIPPET + NAV_HOOK + SB_ANIM + PW_EYE + AUTH_CHIP;
    return i < 0 ? html + snip : html.slice(0, i) + snip + html.slice(i);
}

function send(res, code, text) {
    res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(text);
}
function sendJson(res, obj, code) {
    const body = JSON.stringify(obj);
    res.writeHead(code || 200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store'
    });
    res.end(body);
}

function findKioskPage() {
    const has = dir => { try { return fs.readdirSync(dir).find(n => n.toLowerCase() === 'kiosk.html'); } catch (e) { return null; } };
    let n = has(ROOT);
    if (n) return '/' + n;
    let dirs = []; try { dirs = fs.readdirSync(ROOT, { withFileTypes: true }); } catch (e) { return null; }
    for (const d of dirs) {
        if (!d.isDirectory() || d.name.startsWith('.') || d.name === 'node_modules') continue;
        n = has(path.join(ROOT, d.name));
        if (n) return '/' + d.name + '/' + n;
    }
    return null;
}

function serveStatic(pathname, req, res) {
    let rel;
    try { rel = decodeURIComponent(pathname); } catch (e) { return send(res, 400, 'Bad Request'); }
    if (rel.indexOf('\0') !== -1) return send(res, 400, 'Bad Request');
    if (rel === '/' && !HIDE_PATH) { res.writeHead(302, { Location: '/Index.html' }); return res.end(); }
    if (rel === '/') {
        const body = Buffer.from(SHELL_HTML, 'utf8');
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Content-Length': body.length, 'Cache-Control': 'no-cache' });
        return res.end(req.method === 'HEAD' ? undefined : body);
    }
    if (/^\/login\/?$/i.test(rel)) rel = '/Login.html';
    // URL สั้น: /manual (หรือ /Manual) → หน้าคู่มือ Manual/Manual.html (ไม่เปลี่ยน URL บนแถบที่อยู่)
    if (/^\/manual\/$/i.test(rel)) { res.writeHead(302, { Location: '/manual' }); return res.end(); }
    if (/^\/manual$/i.test(rel)) rel = '/Manual/Manual.html';
    // URL สั้น: /kiosk → หาไฟล์ Kiosk.html (ไม่สนตัวพิมพ์) ที่รากหรือในโฟลเดอร์ย่อยชั้นเดียว — ย้ายไฟล์ไปโฟลเดอร์ไหนก็ยังเข้าได้
    if (/^\/kiosk\/?$/i.test(rel)) {
        const found = findKioskPage();
        if (!found) return send(res, 404, 'ไม่พบไฟล์ Kiosk.html — วางไว้ในโฟลเดอร์เดียวกับ server.js หรือในโฟลเดอร์ย่อย');
        rel = found;
    }

    let abs = path.join(ROOT, path.normalize(rel));
    if (abs !== ROOT && !abs.startsWith(ROOT + path.sep)) return send(res, 403, 'Forbidden');

    const parts = path.relative(ROOT, abs).split(path.sep);
    if (parts.some(p => p.startsWith('.') || p === 'node_modules') || (parts.length === 1 && PRIVATE.has(parts[0].toLowerCase()))) {
        return send(res, 404, 'Not Found');
    }
    // URL เดิมที่ลงท้าย .php (เช่น Pi ที่ตั้งไว้เป็น slide-improve-1-No%20clock.php) → ถ้ามีไฟล์ .html ชื่อเดียวกัน (หรือชื่อเดียวกันที่ช่องว่างเปลี่ยนเป็น -) เสิร์ฟไฟล์นั้นแทน
    if (path.extname(abs).toLowerCase() === '.php') {
        const base = abs.slice(0, -4);
        const alt = [base + '.html', base.replace(/ /g, '-') + '.html'].find(f => fs.existsSync(f));   // ชื่อเดิม หรือชื่อที่เปลี่ยนช่องว่างเป็น -
        if (alt) abs = alt;
    } else if (!path.extname(abs) && !fs.existsSync(abs)) {   // ไม่มีนามสกุล (เช่น /slide-improve-1-No%20clock) → ลองหา .html ชื่อเดียวกัน
        const alt = [abs + '.html', abs.replace(/ /g, '-') + '.html'].find(f => fs.existsSync(f));
        if (alt) abs = alt;
    }
    // กันไม่ให้เผยซอร์สโค้ด PHP — ไฟล์ .php ต้องรันด้วย PHP
    if (path.extname(abs).toLowerCase() === '.php') {
        return send(res, 501, 'ไฟล์ .php ต้องรันด้วยเซิร์ฟเวอร์ PHP — เซิร์ฟเวอร์ Node.js นี้เสิร์ฟไฟล์ชนิดนี้ไม่ได้');
    }

    fs.stat(abs, (err, st) => {
        if (err) return send(res, 404, 'Not Found');
        let file = abs;
        if (st.isDirectory()) {
            file = ['index.html', 'Index.html'].map(n => path.join(abs, n)).find(f => fs.existsSync(f));
            if (!file) return send(res, 404, 'Not Found');
            st = fs.statSync(file);
        }
        if (path.extname(file).toLowerCase() === '.html') {      // หน้า HTML: แทรกปุ่มแฮมเบอร์เกอร์ก่อนส่ง
            return fs.readFile(file, 'utf8', (e, html) => {
                if (e) return send(res, 500, 'Server error');
                if (ENV.monitor_debug === '1') console.log('[page] ' + new Date().toLocaleTimeString('en-GB') + ' ' + req.method + ' ' + pathname + ' ← ' + (req.headers['sec-fetch-dest'] || '?') + ' ' + (req.headers.referer || '-'));
                const body = Buffer.from(injectSidebar(html.replace(/^﻿/, '')), 'utf8');
                res.writeHead(200, { 'Content-Type': MIME['.html'], 'Content-Length': body.length, 'Cache-Control': 'no-cache' });
                res.end(req.method === 'HEAD' ? undefined : body);
            });
        }
        const ctype = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
        const rg = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');      // รองรับ Range เพื่อให้เลื่อนเพลง/วิดีโอได้
        if (rg && (rg[1] || rg[2])) {
            let start = rg[1] ? Number(rg[1]) : Math.max(0, st.size - Number(rg[2]));
            let end = rg[1] && rg[2] ? Math.min(Number(rg[2]), st.size - 1) : st.size - 1;
            if (start > end || start >= st.size) { res.writeHead(416, { 'Content-Range': 'bytes */' + st.size }); return res.end(); }
            res.writeHead(206, { 'Content-Type': ctype, 'Accept-Ranges': 'bytes', 'Content-Range': 'bytes ' + start + '-' + end + '/' + st.size, 'Content-Length': end - start + 1 });
            if (req.method === 'HEAD') return res.end();
            return fs.createReadStream(file, { start, end }).on('error', () => res.destroy()).pipe(res);
        }
        res.writeHead(200, { 'Content-Type': ctype, 'Accept-Ranges': 'bytes', 'Content-Length': st.size });
        if (req.method === 'HEAD') return res.end();
        fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
    });
}

let firstCheck = null;

// GET /api/media → { ok, files: [{ name, url, kind: image|video|audio }] }  รายการไฟล์ในโฟลเดอร์ Uploads/ (ไม่รวมโฟลเดอร์ย่อย)
const MEDIA_KIND = { '.jpg': 'image', '.jpeg': 'image', '.png': 'image', '.gif': 'image', '.webp': 'image', '.svg': 'image',
    '.mp4': 'video', '.webm': 'video', '.mp3': 'audio', '.m4a': 'audio', '.wav': 'audio', '.ogg': 'audio', '.aac': 'audio' };
function listMedia() {
    let names = [];
    try { names = fs.readdirSync(path.join(ROOT, 'Uploads')); } catch (e) { return { ok: true, files: [] }; }
    const files = names.filter(n => !n.startsWith('.') && MEDIA_KIND[path.extname(n).toLowerCase()])
        .sort((a, b) => a.localeCompare(b, 'th', { numeric: true })).slice(0, 200)
        .map(n => ({ name: n, url: '/Uploads/' + encodeURIComponent(n), kind: MEDIA_KIND[path.extname(n).toLowerCase()] }));
    return { ok: true, files };
}

// ---------------------------------------------------------------- เพิ่มจอผ่านหน้าเว็บ
// POST /api/devices/delete  body { ip }  (header เดียวกัน) — ลบจอออกจาก devices.json
// POST /api/devices/add   header  X-Admin-Pass: <MONITOR_ADMIN_PASS ใน .env>   body JSON { ip, name, building, area, floor, line, point, type, port }
// เขียนลง devices.json (สำรองไว้ที่ .devices.json.bak) แล้วโหลดใหม่ทันที — ถ้าไม่ได้ตั้ง MONITOR_ADMIN_PASS ฟีเจอร์นี้ปิดอยู่
const crypto = require('crypto');
const adminFails = new Map();      // remoteAddress -> { n, until }
function adminPassOk(given) {
    const a = crypto.createHash('sha256').update(String(given || '')).digest();
    const b = crypto.createHash('sha256').update(String(ENV.monitor_admin_pass || '')).digest();
    return crypto.timingSafeEqual(a, b);
}
function cleanText(v, max) { return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max); }
function readBody(req, limit) {
    return new Promise((resolve, reject) => {
        let size = 0; const chunks = [];
        req.on('data', c => { size += c.length; if (size > limit) { reject(httpError(413, 'ข้อมูลใหญ่เกินไป')); req.destroy(); } else chunks.push(c); });
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
    });
}
function adminGate(req) {
    if (!(ENV.monitor_admin_pass || '').length) throw httpError(403, 'ยังไม่ได้เปิดใช้: ให้ผู้ดูแลตั้ง MONITOR_ADMIN_PASS ในไฟล์ .env แล้วรีสตาร์ทระบบ');
    const who = req.socket.remoteAddress || '?';
    const f = adminFails.get(who);
    if (f && f.until > Date.now()) throw httpError(429, 'ใส่รหัสผิดหลายครั้ง กรุณารอสักครู่แล้วลองใหม่');
    if (!adminPassOk(req.headers['x-admin-pass'])) {
        const n = ((f && f.n) || 0) + 1;
        adminFails.set(who, { n, until: n >= 5 ? Date.now() + 5 * 60 * 1000 : 0 });
        throw httpError(401, 'รหัสผู้ดูแลไม่ถูกต้อง');
    }
    adminFails.delete(who);
    return who;
}
function saveDevicesFile(raw) {
    try { fs.copyFileSync(DEVICES_FILE, path.join(ROOT, '.devices.json.bak')); } catch (e) { /* ไม่มีไฟล์เดิมก็ไม่ต้องสำรอง */ }
    const tmp = DEVICES_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, DEVICES_FILE);
}
function readDevicesRaw() {
    let raw;
    try { raw = JSON.parse(fs.readFileSync(DEVICES_FILE, 'utf8')); }
    catch (e) { if (e.code !== 'ENOENT') throw httpError(500, 'อ่าน devices.json ไม่ได้ (รูปแบบไฟล์เสีย) — ยังไม่ได้แก้ไขอะไร'); raw = { name: '', subnet: '', layout: [], devices: [] }; }
    if (!Array.isArray(raw.devices)) raw.devices = [];
    if (!Array.isArray(raw.layout)) raw.layout = [];
    return raw;
}
async function handleDeleteDevice(req, res) {
    try {
        const who = adminGate(req);
        let b;
        try { b = JSON.parse(await readBody(req, 2048)); } catch (e) { if (e.status) throw e; throw httpError(400, 'รูปแบบข้อมูลไม่ถูกต้อง'); }
        const ip = cleanText(b.ip, 45);
        const raw = readDevicesRaw();
        const gone = raw.devices.filter(d => d && d.ip === ip);
        if (!gone.length) throw httpError(404, 'ไม่พบ IP นี้ในรายการ');
        raw.devices = raw.devices.filter(d => !(d && d.ip === ip));      // ถ้าไฟล์มี IP ซ้ำ ลบออกทุกรายการ
        saveDevicesFile(raw);
        console.log('[config] ลบจอผ่านหน้าเว็บ: ' + ip + ' (' + (gone[0].name || '') + ') จาก ' + who);
        loadConfig();
        state.delete(ip);
        return sendJson(res, { ok: true });
    } catch (e) {
        return sendJson(res, { ok: false, message: e.message }, e.status || 500);
    }
}
async function handleAddDevice(req, res) {
    try {
        const who = adminGate(req);
        let b;
        try { b = JSON.parse(await readBody(req, 8192)); } catch (e) { if (e.status) throw e; throw httpError(400, 'รูปแบบข้อมูลไม่ถูกต้อง'); }

        const ip = cleanText(b.ip, 45);
        if (net.isIPv4(ip) === false) throw httpError(400, 'IP ไม่ถูกต้อง (ต้องเป็น IPv4 ครบ 4 ชุด เช่น 192.168.1.50)');
        const name = cleanText(b.name, 80);
        if (!name) throw httpError(400, 'กรุณาใส่ชื่อจอ');
        const building = cleanText(b.building, 40);
        if (!building) throw httpError(400, 'กรุณาเลือกหรือใส่ชื่ออาคาร');
        const dev = { ip, name, type: cleanText(b.type, 40) || 'Digital display', building,
            area: cleanText(b.area, 40), floor: cleanText(b.floor, 40), line: cleanText(b.line, 60), point: cleanText(b.point, 40) };
        if (b.port !== undefined && String(b.port).trim() !== '') {
            const pt = parsePort(b.port);
            if (!pt) throw httpError(400, 'พอร์ตไม่ถูกต้อง (1–65535)');
            if (pt !== DEFAULT_PROBE_PORT) dev.port = pt;
        }

        const raw = readDevicesRaw();
        if (raw.devices.some(d => d && d.ip === ip)) throw httpError(409, 'IP นี้มีอยู่ในรายการแล้ว');
        if (!raw.layout.some(l => l && l.building === building)) raw.layout.push({ building, area: dev.area });
        raw.devices.push(dev);

        saveDevicesFile(raw);
        console.log('[config] เพิ่มจอผ่านหน้าเว็บ: ' + ip + ' (' + name + ') จาก ' + who);
        loadConfig();
        return sendJson(res, { ok: true, device: dev });
    } catch (e) {
        return sendJson(res, { ok: false, message: e.message }, e.status || 500);
    }
}

if (authApi) authApi.init({ sendJson, readBody, httpError, env: ENV });

const server = http.createServer(async (req, res) => {
    try {
        const url = new URL(req.url, 'http://localhost');
        if (url.pathname === '/__ver') return sendJson(res, { ok: true, navHook: 'v13-login', kiosk: !!kioskApi, login: !!authApi && authApi.required() });
        if (authApi) {
            if (await authApi.handle(req, res, url)) return;
            if (await authApi.gate(req, res, url)) return;       // ถ้าเปิด MONITOR_REQUIRE_LOGIN=1 และยังไม่ล็อกอิน → เด้งไป /Login.html หรือ 401
        }
        if (url.pathname === '/api/information/screens' && req.method === 'GET') return sendJson(res, { ok: true, screens: kioskApi ? kioskApi.screens(config.devices) : [] });
        if (url.pathname === '/api/information') return inputApi.handle(req, res, url, {
            adminGate,
            screens: () => (kioskApi ? kioskApi.screens(config.devices) : []),
            notifyScreen: ip => (kioskApi ? kioskApi.pushReload(ip, ENV) : Promise.resolve(false))
        });
        if (url.pathname.startsWith('/api/kiosk') && kioskApi && await kioskApi.handle(req, res, url, { sendJson, readBody, adminGate, httpError, root: ROOT, env: ENV })) return;
        if (req.method === 'POST' && url.pathname === '/api/devices/add') return handleAddDevice(req, res);
        if (req.method === 'POST' && url.pathname === '/api/devices/delete') return handleDeleteDevice(req, res);
        if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method Not Allowed');
        if (url.pathname === '/api/time') {
            try {
                const epoch = await getTimeEpoch();
                return sendJson(res, { ok: true, epoch, now: new Date(epoch).toISOString(), tz: TZ });
            } catch (e) {
                return sendJson(res, { ok: false, message: e.message }, e.status || 502);
            }
        }
        if (url.pathname === '/api/media') return sendJson(res, listMedia());
        if (await slidesApi.handle(req, res, url)) return;
        if (url.pathname === '/api/scan') {
            try {
                const data = await getScan(url.searchParams.get('refresh') === '1');
                return sendJson(res, Object.assign({ ok: true }, data));
            } catch (e) {
                return sendJson(res, { ok: false, message: e.message }, e.status || 500);
            }
        }
        if (url.pathname === '/api/devices') {
            if (url.searchParams.get('refresh') === '1') await checkAll();
            else await firstCheck;
            return sendJson(res, payload());
        }
        return serveStatic(url.pathname, req, res);
    } catch (e) {
        console.error(e);
        if (!res.headersSent) send(res, 500, 'Server error');
    }
});

// ---------------------------------------------------------------- start
loadConfig();
firstCheck = checkAll();
setInterval(checkAll, CHECK_INTERVAL_MS);
fs.watchFile(DEVICES_FILE, { interval: 2000 }, () => { loadConfig(); checkAll(); });

const PORT_FIXED = !!PORT_OK;   // ตั้งพอร์ตเองใน .env → ไม่ลองพอร์ตอื่นให้

function start(port, left) {
    const onListening = () => {
        server.removeListener('error', onError);
        console.log('Monitor CMS พร้อมใช้งาน:  http://localhost:' + server.address().port + '/Index.html');
        console.log('ฟังที่ ' + HOST + ':' + server.address().port);
        console.log('ตรวจสถานะทุก ' + CHECK_INTERVAL_MS / 1000 + ' วินาที · หมดเวลา ' + TIMEOUT_MS + ' ms · พอร์ตเริ่มต้น ' + DEFAULT_PROBE_PORT);
        console.log('API เวลา (/api/time): ' + (ENV.time ? 'ตั้งค่าแล้ว (ค่า time ใน .env)' : 'ยังไม่ได้ตั้งค่า time ใน .env'));
        console.log('หมายเหตุ: ระบบนี้ยังไม่มีการล็อกอิน — ใช้ในเครือข่ายภายในเท่านั้น');
    };
    const onError = err => {
        server.removeListener('listening', onListening);
        if ((err.code === 'EACCES' || err.code === 'EADDRINUSE') && !PORT_FIXED && left > 0) {
            console.warn('[server] พอร์ต ' + port + ' ใช้ไม่ได้ (' + err.code + ') — ลองพอร์ต ' + (port + 1));
            return start(port + 1, left - 1);
        }
        if (err.code === 'EACCES') {
            console.error('[server] ไม่มีสิทธิ์ใช้พอร์ต ' + port + ' — บน Windows พอร์ตบางช่วงถูกกันไว้ (Hyper-V / WSL / Docker) หรือถูกโปรแกรมความปลอดภัยบล็อก');
            console.error('         → เปลี่ยน MONITOR_PORT ใน .env เช่น MONITOR_PORT=5055');
        } else if (err.code === 'EADDRINUSE') {
            console.error('[server] พอร์ต ' + port + ' ถูกโปรแกรมอื่นใช้อยู่ → เปลี่ยน MONITOR_PORT ใน .env');
        } else {
            console.error('[server]', err);
        }
        process.exit(1);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    try {
        server.listen(port, HOST);
    } catch (e) {
        console.error('[server] เปิดพอร์ตไม่ได้ (port=' + port + ', host=' + HOST + '): ' + e.message);
        process.exit(1);
    }
}
start(PORT, 20);