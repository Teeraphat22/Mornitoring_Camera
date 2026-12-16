'use strict';
/*
 * Monitor CMS — API สไลด์
 *
 *   GET /api/slides?type=MAGNET2            → { ok, type, base, slides: [{ type, content, duration }] }
 *   GET /api/slides?type=MAGNET1,MAGNET2    → หลายชุด (คั่นด้วยจุลภาค, สูงสุด 6)     type ว่าง = แถวที่ไม่ระบุชุด
 *   เพิ่ม &clock=0                           → ไม่แทรกสไลด์นาฬิกา
 *
 * ไฟล์นี้แยกจาก server.js — ต่อเข้า server.js แล้ว (require('./slides-api') + PRIVATE)
 * ฐานข้อมูล: Microsoft SQL Server ผ่าน db.js (ต้อง  npm install mssql  และตั้งค่า MONITOR_DB_* ใน .env — ดูหัวไฟล์ db.js)
 */
const path = require('path');
const db = require('./db');

// โฟลเดอร์ที่เก็บไฟล์สื่อ — ค่า file_path ในตารางที่ไม่ขึ้นต้นด้วย http หรือ / จะถูกต่อท้ายด้วยค่านี้
// (เดิมใน PHP คือ '/IOT-Information/')
const MEDIA_BASE = '/Uploads/';
const DEFAULT_DURATION_S = 7;
const TZ = 'Asia/Bangkok';

// ---------------------------------------------------------------- แปลงแถวในตาราง → สไลด์ (ตรรกะเดียวกับ PHP)
const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg']);
const FIXED_CLOCK_MS = 30000;

function classify(filePath) {
    const isUrl = /^http/i.test(filePath);
    let clean = filePath.split('#')[0].split('?')[0];
    const ext = path.extname(clean).replace('.', '').toLowerCase();
    if (filePath.includes('api/stream')) return 'image';
    if (ext === 'mp4') return 'video';
    if (ext === 'pdf') return 'iframe';
    if (IMAGE_EXT.has(ext)) return 'image';
    if (isUrl) return 'iframe';
    return 'image';
}

// slideType: ชื่อชุดเดียว ('MAGNET2') หรือหลายชุด (['MAGNET1','MAGNET2'])
// ชุด MAGNET2 อย่างเดียว = ไม่แทรกนาฬิกา, นอกนั้นแทรกนาฬิกาต่อท้ายสื่อทุกชิ้น (เหมือน PHP เดิม)
function buildSlides(rows, slideType, noClock) {
    const types = Array.isArray(slideType) ? slideType : [slideType];
    const withClock = !noClock && !(types.length === 1 && types[0] === 'MAGNET2');
    const slides = [];
    rows.forEach(row => {
        let fp = String(row.file_path || '').trim();
        if (!fp) return;
        if (!/^http/i.test(fp) && !fp.startsWith('/')) fp = MEDIA_BASE + fp;
        const sec = Number(row.display_duration);
        slides.push({ type: classify(fp), content: fp, duration: (sec > 0 ? sec : DEFAULT_DURATION_S) * 1000 });
        if (withClock) slides.push({ type: 'clock', content: null, duration: FIXED_CLOCK_MS });
    });
    if (!rows.length && withClock) slides.push({ type: 'clock', content: null, duration: 60000 });  // ไม่มีสื่อเลย → นาฬิกาอย่างเดียว
    return slides;
}

const dateFmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });   // YYYY-MM-DD

const clockFmt = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });   // HH:MM
const wdayFmt = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short' });
const WDAY = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

// ตรวจ "วันในสัปดาห์" (days_of_week เช่น '1,2,3,4,5'; ว่าง = ทุกวัน) และ "ช่วงเวลา" ต่อวัน (start_time–end_time; ข้ามเที่ยงคืนได้ เช่น 22:00–06:00)
function activeNow(row, now) {
    const hhmm = clockFmt.format(now), wd = WDAY[wdayFmt.format(now)];
    const days = String(row.days_of_week || '').split(',').filter(x => x !== '');
    if (days.length && days.indexOf(String(wd)) < 0) return false;
    const st = row.start_time || '', en = row.end_time || '';
    if (st && en) return st < en ? (hhmm >= st && hhmm < en) : (hhmm >= st || hhmm < en);
    if (st) return hhmm >= st;
    if (en) return hhmm < en;
    return true;
}

async function loadSlides(types, noClock) {
    const now = new Date();
    const rows = (await db.slideRows(types, dateFmt.format(now))).filter(r => activeNow(r, now));
    return buildSlides(rows, types, noClock);
}

// ---------------------------------------------------------------- HTTP handler
// คืน true ถ้าจัดการคำขอนี้แล้ว (เป็น /api/slides)
async function handle(req, res, url) {
    if (url.pathname !== '/api/slides') return false;
    const raw = url.searchParams.get('type');
    // ไม่ส่ง type → MAGNET2 | ส่งค่าว่าง → แถวที่ type_slide ว่าง | หลายชุดคั่นด้วยจุลภาค เช่น MAGNET1,MAGNET2
    const types = String(raw === null ? 'MAGNET2' : raw).toUpperCase().split(',').map(x => x.trim());
    const type = types.join(',');
    let code = 200, body;
    if (types.length > 6 || !types.every(t => /^[A-Z0-9_]{0,30}$/.test(t))) {
        code = 400; body = { ok: false, message: 'type ไม่ถูกต้อง' };
    } else {
        try { body = { ok: true, type, base: MEDIA_BASE, slides: await loadSlides(types, url.searchParams.get('clock') === '0') }; }
        catch (e) {
            console.error('[slides] ' + e.message);
            code = e.status || 500;
            body = { ok: false, message: e.status ? e.message : 'อ่านฐานข้อมูลไม่ได้' };
        }
    }
    const text = JSON.stringify(body);
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store' });
    res.end(text);
    return true;
}

module.exports = { handle, buildSlides, classify, activeNow, MEDIA_BASE };