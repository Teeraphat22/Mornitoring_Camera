'use strict';
/*
 * Monitor CMS — API หน้า "เพิ่มข้อมูล" (แทน Backend/input_information.php เดิม)
 *
 *   GET  /api/information               → { ok, data: [ ...แถวที่ยังไม่ถูกลบ, ใหม่สุดก่อน ] }
 *   GET  /api/information?edit_id=12    → { ok, data: { ...แถวเดียว } }
 *   POST /api/information  (multipart/form-data)
 *          มี delete_id                 → ลบ (soft delete — เก็บชื่อผู้ลบและเวลา)   ต้องมี deleted_by
 *          มี update_id                 → แก้ไขแถวนั้น (ถ้าไม่ส่งไฟล์/ลิงก์ใหม่ จะคงของเดิม)
 *          ไม่มี                         → เพิ่มใหม่ 1 แถวต่อ 1 หมวดหมู่ที่เลือก
 *
 * การเขียน (POST) ต้องมีหัว  X-Admin-Pass: <MONITOR_ADMIN_PASS ใน .env>  (ตรวจโดย server.js ผ่าน ctx.adminGate)
 * ไฟล์อัปโหลดเก็บที่โฟลเดอร์ Uploads/ (ข้าง server.js) — รับเฉพาะ jpg, png, gif, webp, pdf, mp4 และตรวจ "ลายเซ็นไฟล์" จริง
 * ตารางฐานข้อมูล (SQL Server) สร้าง/เพิ่มคอลัมน์ให้อัตโนมัติ (ดู ensureSchema ใน db.js)
 */
const fs = require('fs');
const path = require('path');
const db = require('./db');

const UPLOAD_DIR = path.join(__dirname, 'Uploads');
const MAX_UPLOAD = 100 * 1024 * 1024;          // 100 MB ต่อคำขอ
const MAX_TYPES = 6;

function httpError(status, message) { const e = new Error(message); e.status = status; return e; }

// ---------------------------------------------------------------- อ่าน body / multipart
function readBuffer(req, limit) {
    return new Promise((resolve, reject) => {
        const declared = Number(req.headers['content-length']);
        if (declared > limit) { req.resume(); return reject(httpError(413, 'ไฟล์ใหญ่เกิน ' + Math.round(limit / 1048576) + ' MB')); }
        let size = 0; const chunks = [];
        req.on('data', c => {
            size += c.length;
            if (size > limit) { reject(httpError(413, 'ไฟล์ใหญ่เกิน ' + Math.round(limit / 1048576) + ' MB')); req.destroy(); }
            else chunks.push(c);
        });
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}

function parseMultipart(buf, boundary) {
    const fields = {}, files = {};
    const delim = Buffer.from('--' + boundary);
    let pos = buf.indexOf(delim);
    while (pos !== -1) {
        pos += delim.length;
        if (buf[pos] === 45 && buf[pos + 1] === 45) break;             // "--" = จบ
        pos += 2;                                                      // ข้าม CRLF
        const headEnd = buf.indexOf('\r\n\r\n', pos);
        if (headEnd === -1) break;
        const head = buf.slice(pos, headEnd).toString('utf8');
        const next = buf.indexOf(delim, headEnd + 4);
        if (next === -1) break;
        const data = buf.slice(headEnd + 4, next - 2);                 // ตัด CRLF ก่อน boundary
        const nm = /name="([^"]*)"/i.exec(head);
        if (nm) {
            const fn = /filename="([^"]*)"/i.exec(head);
            if (fn) { if (fn[1] !== '' || data.length) files[nm[1]] = { filename: fn[1], data }; }
            else {
                const key = nm[1], val = data.toString('utf8');
                if (key.endsWith('[]')) (fields[key] = fields[key] || []).push(val); else fields[key] = val;
            }
        }
        pos = next;
    }
    return { fields, files };
}

// ---------------------------------------------------------------- ตรวจ/ล้างข้อมูล
const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);

// คำอธิบายอนุญาตเฉพาะ <b> <i> <u> <br> (ตามปุ่มในฟอร์ม) — แท็กอื่นถูก escape กัน XSS เวลานำไปแสดงเป็น HTML
function sanitizeDesc(v) {
    let t = clean(v, 5000).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    t = t.replace(/&lt;(\/?)(b|i|u)&gt;/gi, '<$1$2>').replace(/&lt;br\s*\/?&gt;/gi, '<br>');
    return t;
}
function dateOrNull(v, label) {
    const s = clean(v, 10);
    if (!s) return null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || isNaN(Date.parse(s + 'T00:00:00Z'))) throw httpError(400, label + 'ไม่ถูกต้อง');
    return s;
}

// ลายเซ็นไฟล์จริง ๆ (ไม่เชื่อแค่นามสกุล)
const SIGNATURES = {
    '.jpg':  b => b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF,
    '.jpeg': b => b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF,
    '.png':  b => b.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])),
    '.gif':  b => /^GIF8[79]a/.test(b.slice(0, 6).toString('latin1')),
    '.webp': b => b.slice(0, 4).toString('latin1') === 'RIFF' && b.slice(8, 12).toString('latin1') === 'WEBP',
    '.pdf':  b => b.slice(0, 5).toString('latin1') === '%PDF-',
    '.mp4':  b => b.slice(4, 8).toString('latin1') === 'ftyp'
};

function saveUpload(file) {
    const ext = path.extname(file.filename || '').toLowerCase();
    if (!SIGNATURES[ext]) throw httpError(400, 'รองรับเฉพาะไฟล์ JPG, PNG, GIF, WEBP, PDF, MP4');
    if (!file.data.length) throw httpError(400, 'ไฟล์ว่างเปล่า');
    if (!SIGNATURES[ext](file.data)) throw httpError(400, 'เนื้อไฟล์ไม่ตรงกับนามสกุล ' + ext);
    let base = path.basename(file.filename, path.extname(file.filename)).normalize('NFC')
        .replace(/[^\p{L}\p{M}\p{N}._-]+/gu, '_').replace(/^[._]+|[._]+$/g, '').slice(0, 80) || 'file';
    const name = Date.now().toString(36) + '_' + base + ext;
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    fs.writeFileSync(path.join(UPLOAD_DIR, name), file.data, { flag: 'wx' });
    return name;                                                      // เก็บเป็นชื่อไฟล์ใน Uploads/ (หน้าสไลด์ต่อ /Uploads/ ให้เอง)
}
function checkLink(v) {
    const s = clean(v, 2000);
    if (!s) return '';
    let u; try { u = new URL(s); } catch (e) { throw httpError(400, 'ลิงก์ไม่ถูกต้อง'); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw httpError(400, 'ลิงก์ต้องขึ้นต้นด้วย http:// หรือ https://');
    return u.href;
}

// ---------------------------------------------------------------- อ่านข้อมูล
async function list() { return { ok: true, data: await db.listItems() }; }
async function getOne(id) {
    const row = await db.getItem(id);
    if (!row) throw httpError(404, 'ไม่พบข้อมูลนี้');
    return { ok: true, data: row };
}

async function write(req, ctx) {
    ctx.adminGate(req);                                               // ไม่มีรหัสหรือรหัสผิด → throw 401/403/429
    const ct = String(req.headers['content-type'] || '');
    const bm = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ct);
    if (!/^multipart\/form-data/i.test(ct) || !bm) throw httpError(400, 'ต้องส่งแบบ multipart/form-data');
    const { fields, files } = parseMultipart(await readBuffer(req, MAX_UPLOAD + 1048576), bm[1] || bm[2]);
    // ---- ลบ ----
    if (fields.delete_id) {
        const id = parseInt(fields.delete_id, 10);
        const by = clean(fields.deleted_by, 100);
        if (!(id > 0)) throw httpError(400, 'รหัสรายการไม่ถูกต้อง');
        if (!by) throw httpError(400, 'ต้องกรอกชื่อผู้ลบ');
        if (!(await db.softDelete(id, by))) throw httpError(404, 'ไม่พบข้อมูลนี้ (อาจถูกลบไปแล้ว)');
        console.log('[info] ลบรายการ #' + id + ' โดย ' + by);
        return { ok: true, message: 'ลบข้อมูลเรียบร้อยแล้ว' };
    }

    // ---- ตรวจข้อมูลฟอร์ม ----
    const types = (fields['type_slide[]'] || (fields.type_slide ? [fields.type_slide] : []))
        .map(t => clean(t, 30).toUpperCase()).filter((t, i, a) => t && a.indexOf(t) === i);
    if (!types.length) throw httpError(400, 'กรุณาเลือกหมวดหมู่อย่างน้อย 1 หมวดหมู่');
    if (types.length > MAX_TYPES || !types.every(t => /^[A-Z0-9_]{1,30}$/.test(t))) throw httpError(400, 'หมวดหมู่ไม่ถูกต้อง');
    const title = clean(fields.title, 255);
    if (!title) throw httpError(400, 'กรุณากรอกหัวข้อ');
    const dur = Number(fields.display_duration);
    if (!Number.isInteger(dur) || dur < 1 || dur > 86400) throw httpError(400, 'ระยะเวลาแสดงผลต้องเป็นจำนวนเต็ม 1–86400 วินาที');
    const start = dateOrNull(fields.start_date, 'วันที่เริ่มแสดง');
    const end = dateOrNull(fields.end_date, 'วันที่สิ้นสุด');
    if (start && end && end < start) throw httpError(400, 'วันที่สิ้นสุดต้องไม่ก่อนวันที่เริ่มแสดง');
    // ---- เวลาเปิด/ปิดสไลด์ต่อวัน + วันในสัปดาห์ที่เปิดแสดง ----
    const timeOrNull = (v, label) => {
        const t = clean(v, 5);
        if (!t) return null;
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) throw httpError(400, label + 'ไม่ถูกต้อง (รูปแบบ HH:MM)');
        return t;
    };
    const startTime = timeOrNull(fields.start_time, 'เวลาเปิดสไลด์');
    const endTime = timeOrNull(fields.end_time, 'เวลาปิดสไลด์');
    if (startTime && endTime && startTime === endTime) throw httpError(400, 'เวลาเปิดและเวลาปิดต้องไม่เท่ากัน');
    const dayList = (fields['days[]'] || []).map(x => clean(x, 1)).filter((x, i, a) => /^[0-6]$/.test(x) && a.indexOf(x) === i).sort();
    const days = dayList.length && dayList.length < 7 ? dayList.join(',') : null;     // ไม่เลือกเลย/เลือกครบ 7 วัน = ทุกวัน
    // ---- หน้าจอปลายทาง (เลือกจาก dropdown) ----
    const screenIp = clean(fields.screen_ip, 45);
    let screen = null;
    if (screenIp) {
        screen = (ctx.screens ? ctx.screens() : []).find(x => x.ip === screenIp) || null;
        if (!screen) throw httpError(400, 'ไม่พบหน้าจอนี้ในระบบ');
        if (!screen.types.length) throw httpError(400, 'หน้าจอ "' + screen.name + '" ยังไม่ได้ผูกชุดสไลด์ (ตั้งในเมนู จัดการจอ Pi)');
        const bad = types.filter(t => screen.types.indexOf(t) < 0);
        if (bad.length) throw httpError(400, 'หน้าจอ "' + screen.name + '" แสดงเฉพาะหมวด ' + screen.types.join(', '));
    } else if (!fields.update_id) throw httpError(400, 'กรุณาเลือกชื่อหน้าจอ');
    const status = fields.publish_status === 'draft' ? 'draft' : 'publish';
    const show = fields.show_on_monitor === '1';
    const desc = sanitizeDesc(fields.description);

    const method = fields.input_method === 'link' ? 'link' : 'upload';
    const upFile = files.media_file && files.media_file.data.length ? files.media_file : null;
    const link = method === 'link' ? checkLink(fields.media_link) : '';
    const updateId = fields.update_id ? parseInt(fields.update_id, 10) : 0;

    // ---- แก้ไข ----
    if (fields.update_id) {
        if (!(updateId > 0)) throw httpError(400, 'รหัสรายการไม่ถูกต้อง');
        if (types.length !== 1) throw httpError(400, 'ตอนแก้ไขเลือกได้ทีละ 1 หมวดหมู่');
        let fp = await db.getFilePath(updateId);
        if (fp === null) throw httpError(404, 'ไม่พบข้อมูลนี้');
        if (method === 'upload' && upFile) fp = saveUpload(upFile);
        else if (method === 'link' && link) fp = link;
        if (!(await db.updateItem(updateId, types[0], { title, description: desc, filePath: fp, duration: dur, start, end, status, show, startTime, endTime, days }))) throw httpError(404, 'ไม่พบข้อมูลนี้');
        console.log('[info] แก้ไขรายการ #' + updateId);
        const pushed = screen && ctx.notifyScreen ? await ctx.notifyScreen(screen.ip) : false;
        return { ok: true, message: 'บันทึกการแก้ไขเรียบร้อยแล้ว' + (pushed ? ' (สั่งจอ "' + screen.name + '" รีโหลดแล้ว)' : '') };
    }

    // ---- เพิ่มใหม่ ----
    let fp;
    if (method === 'link') { if (!link) throw httpError(400, 'กรุณากรอกลิงก์ (URL)'); fp = link; }
    else { if (!upFile) throw httpError(400, 'กรุณาเลือกไฟล์'); fp = saveUpload(upFile); }
    await db.insertItems(types, { title, description: desc, filePath: fp, duration: dur, start, end, status, show, startTime, endTime, days });
    console.log('[info] เพิ่มข้อมูล "' + title + '" หมวด ' + types.join(','));
    const pushed = screen && status === 'publish' && ctx.notifyScreen ? await ctx.notifyScreen(screen.ip) : false;
    return { ok: true, message: 'บันทึกข้อมูลเรียบร้อยแล้ว' + (screen ? ' → ส่งไปที่จอ "' + screen.name + '" (' + screen.ip + ')' : '') + (status === 'draft' ? ' (ฉบับร่าง — ยังไม่แสดงบนจอ)' : pushed ? ' สั่งจอรีโหลดแล้ว' : '') };
}

// ---------------------------------------------------------------- HTTP handler: จัดการ /api/information ทุกเมธอด
async function handle(req, res, url, ctx) {
    let code = 200, body;
    try {
        if (req.method === 'GET' || req.method === 'HEAD') {
            const eid = url.searchParams.get('edit_id');
            if (eid !== null) {
                const id = parseInt(eid, 10);
                if (!(id > 0)) throw httpError(400, 'รหัสรายการไม่ถูกต้อง');
                body = await getOne(id);
            } else body = await list();
        } else if (req.method === 'POST') body = await write(req, ctx);
        else throw httpError(405, 'Method Not Allowed');
    } catch (e) {
        if (!e.status) console.error('[info] ' + e.message);
        req.resume();
        code = e.status || 500;
        body = { ok: false, message: e.status ? e.message : 'เกิดข้อผิดพลาดที่เซิร์ฟเวอร์ (ดูข้อความใน console)' };
    }
    const text = JSON.stringify(body);
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : text);
    return true;
}

module.exports = { handle, parseMultipart, sanitizeDesc };