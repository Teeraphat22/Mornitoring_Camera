/*
 * kiosk-api.js — ทะเบียนจอ Raspberry Pi (Kiosk) ตาม MAC Address
 *   GET  /api/kiosk-config?mac=..&ip=..   Pi ถามว่าต้องเปิดหน้าไหน (ไม่ต้องใช้รหัส) — Pi ใหม่ที่ไม่รู้จักจะถูกบันทึกเป็น "ยังไม่ผูกจอ"
 *   GET  /api/kiosk/list                  รายการ Pi ทั้งหมด + หน้าสไลด์ที่เลือกได้      (ต้องมี X-Admin-Pass)
 *   POST /api/kiosk/assign  { mac, name, slide_page_path, slide_type }  ผูก Pi กับหน้าสไลด์ (ต้องมี X-Admin-Pass)
 *   GET  /api/kiosk/screenshot?mac=..     ภาพหน้าจอที่ Pi กำลังแสดง (ต้องมี X-Admin-Pass; server ไปดึงจาก Pi ด้วย MONITOR_PI_TOKEN)
 *   POST /api/kiosk/delete  { mac }                                                       (ต้องมี X-Admin-Pass)
 * เก็บข้อมูลใน .kiosk-devices.json (ไฟล์ขึ้นต้นด้วยจุด → ไม่ถูกเสิร์ฟทางเว็บ)
 */
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');

const FILE = path.join(__dirname, '.kiosk-devices.json');
const MAX_DEVICES = 300;
const MAC_RE = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/;
const TYPE_RE = /^[A-Za-z0-9_,]{0,120}$/;

function load() {
    try { const j = JSON.parse(fs.readFileSync(FILE, 'utf8')); return j && typeof j.devices === 'object' && j.devices ? j : { devices: {} }; }
    catch (e) { return { devices: {} }; }
}
function save(data) {
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, FILE);
}
const clean = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);
const normMac = v => String(v || '').trim().toLowerCase().replace(/-/g, ':');

// หน้าสไลด์ที่เลือกได้ = ไฟล์ slide*.html ที่รากโฟลเดอร์ + ในโฟลเดอร์ย่อยชั้นเดียว
function listPages(root) {
    const out = [];
    const scan = (dir, prefix) => {
        let names = []; try { names = fs.readdirSync(dir); } catch (e) { return; }
        for (const n of names) if (/^slide[^/]*\.html$/i.test(n)) out.push(prefix + n);
    };
    scan(root, '/');
    let dirs = []; try { dirs = fs.readdirSync(root, { withFileTypes: true }); } catch (e) { /* ignore */ }
    for (const d of dirs) {      // โฟลเดอร์ย่อยชั้นเดียว (เช่น Digital-Clock, Raspberry_Pi) ยกเว้นโฟลเดอร์ระบบ/ไฟล์อัปโหลด
        if (d.isDirectory() && !d.name.startsWith('.') && !['node_modules', 'Uploads', 'Manual'].includes(d.name)) scan(path.join(root, d.name), '/' + d.name + '/');
    }
    return out.sort();
}
function pageOk(root, p) {
    if (!/^\/[^?#\\]*\.html$/i.test(p) || p.includes('..') || p.includes('//')) return false;
    return fs.existsSync(path.join(root, p));
}


// ---------------------------------------------------------------- "หน้าจอ" สำหรับ dropdown ในหน้าเพิ่มข้อมูล
// หน้าจอ = อุปกรณ์ใน devices.json (มีชื่อ + IP ของ Raspberry Pi) จับคู่กับ Pi ในทะเบียน kiosk ด้วย IP เพื่อรู้ว่าชุดสไลด์ (หมวดหมู่) ของจอนั้นคืออะไร
const PRIVATE_IP = /^(127\.0\.0\.1|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/;
function typesOf(d) { return String((d && d.slide_type) || '').split(',').map(t => t.trim().toUpperCase()).filter(Boolean); }
function screens(devs) {
    const reg = load().devices, kiosks = Object.keys(reg).map(mac => Object.assign({ mac }, reg[mac]));
    const find = ip => kiosks.find(k => k.ip_seen === ip) || kiosks.find(k => k.ip === ip);
    const out = [], seen = new Set();
    for (const d of devs || []) {
        if (!d || !d.ip || seen.has(d.ip)) continue;
        seen.add(d.ip);
        const k = find(d.ip);
        out.push({ ip: d.ip, name: d.name || d.ip, place: [d.building, d.area, d.floor, d.line, d.point].map(x => String(x || '').trim()).filter(Boolean).join(' · '), types: typesOf(k), page: k ? k.slide_page_path || '' : '', kiosk: !!k });
    }
    for (const k of kiosks) {                       // Pi ที่ลงทะเบียน kiosk แล้วแต่ยังไม่อยู่ใน devices.json
        const ip = k.ip_seen || k.ip;
        if (ip && !seen.has(ip) && PRIVATE_IP.test(ip)) { seen.add(ip); out.push({ ip, name: k.name || ip, place: '', types: typesOf(k), page: k.slide_page_path || '', kiosk: true }); }
    }
    return out;
}
// สั่งให้ Pi รีโหลดหน้าทันทีหลังบันทึกข้อมูล (ไม่รอรอบตรวจสไลด์) — ส่งได้เฉพาะ IP ที่ Pi นั้นติดต่อเข้ามาจริงเท่านั้น (กันส่งรหัสออกไปผิดเครื่อง)
function pushReload(ip, env) {
    return new Promise(resolve => {
        const token = String((env && env.monitor_pi_token) || '').trim();
        const k = Object.values(load().devices).find(x => x.ip_seen === ip);
        if (token.length < 16 || !k || !PRIVATE_IP.test(ip)) return resolve(false);
        const port = parseInt((env && env.monitor_pi_port) || '8080', 10) || 8080;
        const r = http.request({ host: ip, port, path: '/reload', method: 'POST', headers: { 'X-Admin-Token': token, 'Content-Length': 0 }, timeout: 4000 }, pr => { pr.resume(); resolve(pr.statusCode === 200); });
        r.on('timeout', () => { r.destroy(); resolve(false); }); r.on('error', () => resolve(false)); r.end();
    });
}

async function handle(req, res, url, ctx) {
    const { sendJson, readBody, adminGate, httpError, root } = ctx;
    const p = url.pathname;
    if (p === '/api/kiosk-config' && req.method === 'GET') {
        const mac = normMac(url.searchParams.get('mac'));
        if (!MAC_RE.test(mac)) return sendJson(res, { ok: false, message: 'mac ไม่ถูกต้อง' }, 400), true;
        const ip = clean(url.searchParams.get('ip'), 45);
        const data = load();
        let d = data.devices[mac];
        const now = new Date().toISOString();
        if (!d) {
            if (Object.keys(data.devices).length >= MAX_DEVICES) return sendJson(res, { ok: false, message: 'ทะเบียนเต็ม' }, 507), true;
            d = data.devices[mac] = { name: 'Pi ใหม่ (' + mac.slice(-8).replace(/:/g, '') + ')', slide_page_path: '', slide_type: '', first_seen: now };
        }
        d.ip = ip; d.last_seen = now;
        d.ip_seen = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');   // IP จริงที่เห็นจากการเชื่อมต่อ (ปลอมไม่ได้) ใช้ตอนดึงภาพหน้าจอ
        save(data);
        const assigned = !!d.slide_page_path && pageOk(root, d.slide_page_path);
        return sendJson(res, { ok: true, assigned, name: d.name, slide_page_path: assigned ? d.slide_page_path : '', slide_type: d.slide_type || '' }), true;
    }
    if (!p.startsWith('/api/kiosk/')) return false;
    try {
        adminGate(req);
        if (p === '/api/kiosk/list' && req.method === 'GET') {
            const data = load();
            const devices = Object.keys(data.devices).map(mac => Object.assign({ mac }, data.devices[mac]));
            return sendJson(res, { ok: true, devices, pages: listPages(root) }), true;
        }
        if (p === '/api/kiosk/screenshot' && req.method === 'GET') {
            const mac = normMac(url.searchParams.get('mac'));
            const d = MAC_RE.test(mac) ? load().devices[mac] : null;
            if (!d) throw httpError(404, 'ไม่พบ MAC นี้');
            const token = String((ctx.env && ctx.env.monitor_pi_token) || '').trim();
            if (token.length < 16) throw httpError(403, 'ยังไม่ได้ตั้ง MONITOR_PI_TOKEN ใน .env (ต้องตรงกับ ADMIN_TOKEN ของ Pi, ยาวอย่างน้อย 16 ตัวอักษร)');
            const ip = d.ip_seen || '';
            if (!/^(10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$/.test(ip)) throw httpError(409, 'ยังไม่รู้ IP ของ Pi เครื่องนี้ (รอให้ Pi ติดต่อเข้ามาก่อน)');
            const port = parseInt((ctx.env && ctx.env.monitor_pi_port) || '8080', 10) || 8080;
            await new Promise((resolve, reject) => {
                const r = http.get({ host: ip, port, path: '/screenshot', headers: { 'X-Admin-Token': token }, timeout: 9000 }, pr => {
                    if (pr.statusCode !== 200) { pr.resume(); return reject(httpError(502, pr.statusCode === 401 ? 'Pi ปฏิเสธรหัส (MONITOR_PI_TOKEN ไม่ตรงกับ ADMIN_TOKEN ของ Pi)' : 'Pi ถ่ายภาพไม่ได้ (' + pr.statusCode + ')')); }
                    const chunks = []; let n = 0;
                    pr.on('data', c => { n += c.length; if (n > 3 * 1024 * 1024) { r.destroy(); reject(httpError(502, 'ภาพใหญ่เกินไป')); } else chunks.push(c); });
                    pr.on('end', () => {
                        const b = Buffer.concat(chunks);
                        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': b.length, 'Cache-Control': 'no-store' });
                        res.end(b); resolve();
                    });
                });
                r.on('timeout', () => { r.destroy(); reject(httpError(504, 'Pi ไม่ตอบ (ออฟไลน์หรือ Port ถูกปิด)')); });
                r.on('error', () => reject(httpError(504, 'ติดต่อ Pi ไม่ได้ (ออฟไลน์หรือ Port ถูกปิด)')));
            });
            return true;
        }
        if (req.method !== 'POST') throw httpError(405, 'Method Not Allowed');
        let b; try { b = JSON.parse(await readBody(req, 4096)); } catch (e) { if (e.status) throw e; throw httpError(400, 'รูปแบบข้อมูลไม่ถูกต้อง'); }
        const mac = normMac(b.mac);
        if (!MAC_RE.test(mac)) throw httpError(400, 'MAC ไม่ถูกต้อง');
        const data = load();
        if (!data.devices[mac]) throw httpError(404, 'ไม่พบ MAC นี้');
        if (p === '/api/kiosk/assign') {
            const page = clean(b.slide_page_path, 200), type = clean(b.slide_type, 120).toUpperCase();
            if (page && !pageOk(root, page)) throw httpError(400, 'ไม่พบหน้าสไลด์นี้');
            if (!TYPE_RE.test(type)) throw httpError(400, 'ชุดสไลด์ไม่ถูกต้อง');
            const d = data.devices[mac];
            d.name = clean(b.name, 80) || d.name; d.slide_page_path = page; d.slide_type = type;
            save(data);
            return sendJson(res, { ok: true }), true;
        }
        if (p === '/api/kiosk/delete') { delete data.devices[mac]; save(data); return sendJson(res, { ok: true }), true; }
        throw httpError(404, 'Not Found');
    } catch (e) {
        sendJson(res, { ok: false, message: e.message }, e.status || 500);
        return true;
    }
}
module.exports = { handle, listPages, screens, pushReload };