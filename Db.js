'use strict';
/*
 * Monitor CMS — ชั้นฐานข้อมูล (Microsoft SQL Server)
 *
 * ทุกคำสั่ง SQL ของระบบอยู่ในไฟล์นี้ไฟล์เดียว  (slides-api.js และ input-api.js เรียกใช้ฟังก์ชันด้านล่าง)
 * ติดตั้ง:  npm install mssql
 *
 * ค่าเชื่อมต่ออ่านจาก .env (ข้าง server.js) — ใช้เฉพาะคีย์ MONITOR_DB_* เหล่านี้
 *    MONITOR_DB_HOST=192.168.1.10        เครื่อง SQL Server (ชื่อหรือ IP)
 *    MONITOR_DB_PORT=1433                พอร์ต (ค่าเริ่มต้น 1433) — ถ้าใช้ MONITOR_DB_INSTANCE ไม่ต้องใส่
 *    MONITOR_DB_INSTANCE=SQLEXPRESS      (ไม่บังคับ) ชื่อ named instance ต้องเปิดบริการ SQL Server Browser
 *    MONITOR_DB_NAME=monitor_cms         ชื่อฐานข้อมูล
 *    MONITOR_DB_USER=sa                  SQL login (ต้องเปิดโหมด SQL Server and Windows Authentication)
 *    MONITOR_DB_PASS=รหัสผ่าน
 *    MONITOR_DB_ENCRYPT=false            (ไม่บังคับ) true = เข้ารหัสการเชื่อมต่อ (ค่าเริ่มต้น false)
 *    MONITOR_DB_TRUST_CERT=true          (ไม่บังคับ) true = ยอมรับใบรับรองที่เซิร์ฟเวอร์เซ็นเอง (ค่าเริ่มต้น true)
 */
const fs = require('fs');
const path = require('path');

const TABLE = 'dbo.information_improvement_file_path';

function httpError(status, message) { const e = new Error(message); e.status = status; return e; }

// ---------------------------------------------------------------- ค่า DB จาก .env
function readDbEnv() {
    const out = {};
    let text = '';
    try { text = fs.readFileSync(path.join(__dirname, '.env'), 'utf8').replace(/^﻿/, ''); } catch (e) { return out; }
    text.split(/\r?\n/).forEach(line => {
        if (/^\s*#/.test(line)) return;
        const m = line.match(/^\s*(?:export\s+)?(MONITOR_DB_[A-Z_]+)\s*=\s*(.*?)\s*$/i);
        if (!m) return;
        let v = m[2];
        if (v.length >= 2 && ((v[0] === '"' && v.endsWith('"')) || (v[0] === "'" && v.endsWith("'")))) v = v.slice(1, -1);
        else v = v.replace(/\s+#.*$/, '');
        out[m[1].toUpperCase()] = v;
    });
    return out;
}
const asBool = (v, dflt) => (v === undefined || v === '') ? dflt : /^(1|true|yes|on)$/i.test(String(v).trim());

// ---------------------------------------------------------------- การเชื่อมต่อ
let sql = null;
let poolP = null;
function getPool() {
    if (poolP) return poolP;
    try { sql = sql || require('mssql'); }
    catch (e) { throw httpError(503, 'ยังไม่ได้ติดตั้งแพ็กเกจ mssql — รัน  npm install mssql  ในโฟลเดอร์โปรเจกต์'); }
    const c = readDbEnv();
    if (!c.MONITOR_DB_HOST || !c.MONITOR_DB_NAME || !c.MONITOR_DB_USER) throw httpError(503, 'ยังไม่ได้ตั้งค่า MONITOR_DB_HOST / MONITOR_DB_NAME / MONITOR_DB_USER ใน .env');
    const cfg = {
        server: c.MONITOR_DB_HOST,
        database: c.MONITOR_DB_NAME,
        user: c.MONITOR_DB_USER,
        password: c.MONITOR_DB_PASS || '',
        pool: { max: 4, min: 0, idleTimeoutMillis: 30000 },
        connectionTimeout: 8000,
        requestTimeout: 15000,
        options: {
            encrypt: asBool(c.MONITOR_DB_ENCRYPT, false),
            trustServerCertificate: asBool(c.MONITOR_DB_TRUST_CERT, true),
            enableArithAbort: true
        }
    };
    if (c.MONITOR_DB_INSTANCE) cfg.options.instanceName = c.MONITOR_DB_INSTANCE;
    else cfg.port = Number(c.MONITOR_DB_PORT) || 1433;
    const pool = new sql.ConnectionPool(cfg);
    pool.on('error', e => console.error('[db] ' + e.message));
    poolP = pool.connect().catch(e => { poolP = null; throw e; });
    return poolP;
}

// รันคำสั่ง: params = { ชื่อ: [ชนิด, ค่า, 'MAX'(ไม่บังคับ)] }  ชนิดคือชื่อใน mssql เช่น 'NVarChar', 'Int', 'Bit'
async function run(text, params) {
    let pool;
    try { pool = await getPool(); }
    catch (e) { if (e.status) throw e; console.error('[db] เชื่อมต่อไม่ได้: ' + e.message); throw httpError(503, 'เชื่อมต่อฐานข้อมูลไม่ได้ (ดูรายละเอียดใน console ของเซิร์ฟเวอร์)'); }
    try {
        const req = pool.request();
        Object.keys(params || {}).forEach(k => { const [t, v, len] = params[k]; req.input(k, len === 'MAX' ? sql[t](sql.MAX) : sql[t], v); });
        return await req.query(text);
    } catch (e) {
        console.error('[db] คำสั่งผิดพลาด: ' + e.message);
        throw httpError(500, 'อ่าน/เขียนฐานข้อมูลไม่ได้ (ดูรายละเอียดใน console ของเซิร์ฟเวอร์)');
    }
}

// ---------------------------------------------------------------- สร้างตาราง/คอลัมน์ให้เองถ้ายังไม่มี (รันครั้งเดียวต่อการเปิดเซิร์ฟเวอร์; ไม่แตะข้อมูลเดิม)
const SCHEMA_SQL = `
IF OBJECT_ID(N'${TABLE}', N'U') IS NULL
CREATE TABLE ${TABLE} (
    id               INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    type_slide       NVARCHAR(30)  NOT NULL,
    category         NVARCHAR(100) NULL,
    title            NVARCHAR(255) NOT NULL,
    description      NVARCHAR(MAX) NULL,
    file_path        NVARCHAR(MAX) NOT NULL,
    display_duration INT           NOT NULL CONSTRAINT DF_iifp_duration DEFAULT 7,
    start_date       DATE          NULL,
    end_date         DATE          NULL,
    created_at       DATETIME2(0)  NOT NULL CONSTRAINT DF_iifp_created  DEFAULT SYSDATETIME(),
    status           NVARCHAR(10)  NOT NULL CONSTRAINT DF_iifp_status   DEFAULT N'publish',
    show_on_monitor  BIT           NOT NULL CONSTRAINT DF_iifp_show     DEFAULT 1,
    deleted_at       DATETIME2(0)  NULL,
    deleted_by       NVARCHAR(100) NULL,
    start_time       TIME(0)       NULL,
    end_time         TIME(0)       NULL,
    days_of_week     VARCHAR(13)   NULL
);
IF COL_LENGTH(N'${TABLE}', N'start_time') IS NULL
    ALTER TABLE ${TABLE} ADD start_time TIME(0) NULL;
IF COL_LENGTH(N'${TABLE}', N'end_time') IS NULL
    ALTER TABLE ${TABLE} ADD end_time TIME(0) NULL;
IF COL_LENGTH(N'${TABLE}', N'days_of_week') IS NULL
    ALTER TABLE ${TABLE} ADD days_of_week VARCHAR(13) NULL;
IF COL_LENGTH(N'${TABLE}', N'status') IS NULL
    ALTER TABLE ${TABLE} ADD status NVARCHAR(10) NOT NULL CONSTRAINT DF_iifp_status DEFAULT N'publish';
IF COL_LENGTH(N'${TABLE}', N'show_on_monitor') IS NULL
    ALTER TABLE ${TABLE} ADD show_on_monitor BIT NOT NULL CONSTRAINT DF_iifp_show DEFAULT 1;
IF COL_LENGTH(N'${TABLE}', N'deleted_at') IS NULL
    ALTER TABLE ${TABLE} ADD deleted_at DATETIME2(0) NULL;
IF COL_LENGTH(N'${TABLE}', N'deleted_by') IS NULL
    ALTER TABLE ${TABLE} ADD deleted_by NVARCHAR(100) NULL;
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_slide_type_date' AND object_id = OBJECT_ID(N'${TABLE}'))
    CREATE INDEX idx_slide_type_date ON ${TABLE} (type_slide, start_date, end_date);

IF OBJECT_ID(N'dbo.cms_users', N'U') IS NULL
CREATE TABLE dbo.cms_users (
    id              INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    username        NVARCHAR(50)  NOT NULL CONSTRAINT UQ_cms_users_username UNIQUE,
    display_name    NVARCHAR(100) NULL,
    password_hash   VARCHAR(255)  NOT NULL,
    role            VARCHAR(20)   NOT NULL CONSTRAINT DF_cms_users_role DEFAULT 'user',
    is_active       BIT           NOT NULL CONSTRAINT DF_cms_users_active DEFAULT 1,
    failed_attempts INT           NOT NULL CONSTRAINT DF_cms_users_fails DEFAULT 0,
    locked_until    DATETIME2(0)  NULL,
    last_login_at   DATETIME2(0)  NULL,
    last_login_ip   VARCHAR(45)   NULL,
    created_at      DATETIME2(0)  NOT NULL CONSTRAINT DF_cms_users_created DEFAULT SYSDATETIME(),
    updated_at      DATETIME2(0)  NULL
);
IF OBJECT_ID(N'dbo.cms_sessions', N'U') IS NULL
CREATE TABLE dbo.cms_sessions (
    token_hash CHAR(64)      NOT NULL PRIMARY KEY,
    user_id    INT           NOT NULL CONSTRAINT FK_cms_sessions_user REFERENCES dbo.cms_users(id) ON DELETE CASCADE,
    created_at DATETIME2(0)  NOT NULL CONSTRAINT DF_cms_sessions_created DEFAULT SYSDATETIME(),
    expires_at DATETIME2(0)  NOT NULL,
    ip         VARCHAR(45)   NULL,
    user_agent NVARCHAR(200) NULL
);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_cms_sessions_expires' AND object_id = OBJECT_ID(N'dbo.cms_sessions'))
    CREATE INDEX idx_cms_sessions_expires ON dbo.cms_sessions (expires_at);
IF OBJECT_ID(N'dbo.cms_login_log', N'U') IS NULL
CREATE TABLE dbo.cms_login_log (
    id         BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
    username   NVARCHAR(50)  NULL,
    user_id    INT           NULL,
    success    BIT           NOT NULL,
    ip         VARCHAR(45)   NULL,
    user_agent NVARCHAR(200) NULL,
    created_at DATETIME2(0)  NOT NULL CONSTRAINT DF_cms_login_log_created DEFAULT SYSDATETIME()
);
`;
let schemaP = null;
function ensureSchema() {
    if (!schemaP) schemaP = run(SCHEMA_SQL).then(() => true).catch(e => { schemaP = null; throw e; });
    return schemaP;
}

// ---------------------------------------------------------------- สไลด์ที่ต้องแสดงบนจอ
// types: อาร์เรย์ชื่อชุด (ตรวจรูปแบบมาแล้ว)  today: 'YYYY-MM-DD'
async function slideRows(types, today) {
    await ensureSchema();
    const params = { today: ['NVarChar', today] };
    const names = types.map((t, i) => { params['t' + i] = ['NVarChar', t]; return '@t' + i; });
    const r = await run(
        `SELECT file_path, display_duration,
                CONVERT(varchar(5), start_time, 108) AS start_time, CONVERT(varchar(5), end_time, 108) AS end_time, days_of_week
           FROM ${TABLE}
          WHERE type_slide IN (${names.join(', ')})
            AND status = N'publish' AND show_on_monitor = 1 AND deleted_at IS NULL
            AND (start_date IS NULL OR start_date <= CONVERT(date, @today, 23))
            AND (end_date   IS NULL OR end_date   >= CONVERT(date, @today, 23))
          ORDER BY id`, params);
    return r.recordset;
}

// ---------------------------------------------------------------- หน้าเพิ่มข้อมูล
const COLS = `id, type_slide, category, title, description, file_path, display_duration,
              CONVERT(varchar(10), start_date, 23) AS start_date, CONVERT(varchar(10), end_date, 23) AS end_date,
              CONVERT(varchar(5), start_time, 108) AS start_time, CONVERT(varchar(5), end_time, 108) AS end_time, days_of_week,
              status, show_on_monitor, created_at`;

async function listItems() {
    await ensureSchema();
    const r = await run(`SELECT TOP (1000) ${COLS} FROM ${TABLE} WHERE deleted_at IS NULL ORDER BY id DESC`);
    return r.recordset;
}
async function getItem(id) {
    await ensureSchema();
    const r = await run(`SELECT ${COLS} FROM ${TABLE} WHERE id = @id AND deleted_at IS NULL`, { id: ['Int', id] });
    return r.recordset[0] || null;
}
async function getFilePath(id) {
    await ensureSchema();
    const r = await run(`SELECT file_path FROM ${TABLE} WHERE id = @id AND deleted_at IS NULL`, { id: ['Int', id] });
    return r.recordset.length ? r.recordset[0].file_path : null;
}

// d = { title, description, filePath, duration, start, end, status, show }   (start/end เป็น 'YYYY-MM-DD' หรือ null)
function dataParams(d) {
    return {
        title: ['NVarChar', d.title], description: ['NVarChar', d.description, 'MAX'], file_path: ['NVarChar', d.filePath, 'MAX'],
        duration: ['Int', d.duration], start: ['NVarChar', d.start], end: ['NVarChar', d.end],
        status: ['NVarChar', d.status], show: ['Bit', d.show ? 1 : 0],
        stime: ['NVarChar', d.startTime || null], etime: ['NVarChar', d.endTime || null], days: ['VarChar', d.days || null]
    };
}
// เพิ่มหนึ่งแถวต่อหนึ่งหมวดหมู่ ในคำสั่งเดียว (สำเร็จทั้งหมดหรือไม่เลย)
async function insertItems(types, d) {
    await ensureSchema();
    const params = dataParams(d);
    const rows = types.map((t, i) => { params['t' + i] = ['NVarChar', t]; return `(@t${i}, @title, @description, @file_path, @duration, CONVERT(date, @start, 23), CONVERT(date, @end, 23), @status, @show, CONVERT(time(0), @stime), CONVERT(time(0), @etime), @days)`; });
    await run(`INSERT INTO ${TABLE} (type_slide, title, description, file_path, display_duration, start_date, end_date, status, show_on_monitor, start_time, end_time, days_of_week) VALUES ${rows.join(', ')}`, params);
}
async function updateItem(id, type, d) {
    await ensureSchema();
    const params = dataParams(d); params.id = ['Int', id]; params.type = ['NVarChar', type];
    const r = await run(
        `UPDATE ${TABLE}
            SET type_slide = @type, title = @title, description = @description, file_path = @file_path, display_duration = @duration,
                start_date = CONVERT(date, @start, 23), end_date = CONVERT(date, @end, 23), status = @status, show_on_monitor = @show,
                start_time = CONVERT(time(0), @stime), end_time = CONVERT(time(0), @etime), days_of_week = @days
          WHERE id = @id AND deleted_at IS NULL`, params);
    return r.rowsAffected[0] || 0;
}
async function softDelete(id, by) {
    await ensureSchema();
    const r = await run(`UPDATE ${TABLE} SET deleted_at = SYSDATETIME(), deleted_by = @by WHERE id = @id AND deleted_at IS NULL`,
        { id: ['Int', id], by: ['NVarChar', by] });
    return r.rowsAffected[0] || 0;
}

// ---------------------------------------------------------------- ผู้ใช้ / เซสชัน (ระบบล็อกอิน)
const U_COLS = 'id, username, display_name, password_hash, role, is_active, failed_attempts, locked_until';
async function userByName(username) {
    await ensureSchema();
    const r = await run(`SELECT ${U_COLS} FROM dbo.cms_users WHERE username = @u`, { u: ['NVarChar', username] });
    return r.recordset[0] || null;
}
async function countUsers() {
    await ensureSchema();
    return (await run('SELECT COUNT(*) AS n FROM dbo.cms_users')).recordset[0].n;
}
async function listUsers() {
    await ensureSchema();
    return (await run(`SELECT id, username, display_name, role, is_active, failed_attempts, locked_until, CONVERT(varchar(19), last_login_at, 120) AS last_login_at, last_login_ip FROM dbo.cms_users ORDER BY id`)).recordset;
}
async function createUser(username, displayName, passwordHash, role) {
    await ensureSchema();
    await run('INSERT INTO dbo.cms_users (username, display_name, password_hash, role) VALUES (@u, @d, @h, @r)',
        { u: ['NVarChar', username], d: ['NVarChar', displayName || null], h: ['VarChar', passwordHash], r: ['VarChar', role] });
}
async function setPassword(id, passwordHash) {
    await ensureSchema();
    await run('UPDATE dbo.cms_users SET password_hash = @h, failed_attempts = 0, locked_until = NULL, updated_at = SYSDATETIME() WHERE id = @id', { id: ['Int', id], h: ['VarChar', passwordHash] });
}
async function setActive(id, active) {
    await ensureSchema();
    await run('UPDATE dbo.cms_users SET is_active = @a, failed_attempts = 0, locked_until = NULL, updated_at = SYSDATETIME() WHERE id = @id', { id: ['Int', id], a: ['Bit', active ? 1 : 0] });
    if (!active) await run('DELETE FROM dbo.cms_sessions WHERE user_id = @id', { id: ['Int', id] });
}
async function failLogin(id, maxFails, lockMin) {
    await run(`UPDATE dbo.cms_users
                  SET failed_attempts = CASE WHEN failed_attempts + 1 >= @m THEN 0 ELSE failed_attempts + 1 END,
                      locked_until    = CASE WHEN failed_attempts + 1 >= @m THEN DATEADD(minute, @l, SYSDATETIME()) ELSE locked_until END
                WHERE id = @id`, { id: ['Int', id], m: ['Int', maxFails], l: ['Int', lockMin] });
}
async function okLogin(id, ip) {
    await run('UPDATE dbo.cms_users SET failed_attempts = 0, locked_until = NULL, last_login_at = SYSDATETIME(), last_login_ip = @ip WHERE id = @id', { id: ['Int', id], ip: ['VarChar', ip] });
}
async function logLogin(username, userId, ok, ip, ua) {
    try { await run('INSERT INTO dbo.cms_login_log (username, user_id, success, ip, user_agent) VALUES (@u, @id, @ok, @ip, @ua)',
        { u: ['NVarChar', username], id: ['Int', userId], ok: ['Bit', ok ? 1 : 0], ip: ['VarChar', ip], ua: ['NVarChar', ua] }); } catch (e) { /* บันทึกประวัติไม่ได้ไม่ควรทำให้ล็อกอินล้ม */ }
}
async function createSession(hash, userId, hours, ip, ua) {
    await run('DELETE FROM dbo.cms_sessions WHERE expires_at < SYSDATETIME()');          // เก็บกวาดเซสชันหมดอายุ
    await run('INSERT INTO dbo.cms_sessions (token_hash, user_id, expires_at, ip, user_agent) VALUES (@t, @u, DATEADD(hour, @h, SYSDATETIME()), @ip, @ua)',
        { t: ['Char', hash], u: ['Int', userId], h: ['Int', hours], ip: ['VarChar', ip], ua: ['NVarChar', ua] });
}
async function sessionUser(hash) {
    await ensureSchema();
    const r = await run(`SELECT u.id, u.username, u.display_name, u.role
                           FROM dbo.cms_sessions s JOIN dbo.cms_users u ON u.id = s.user_id
                          WHERE s.token_hash = @t AND s.expires_at > SYSDATETIME() AND u.is_active = 1`, { t: ['Char', hash] });
    return r.recordset[0] || null;
}
async function deleteSession(hash) { await run('DELETE FROM dbo.cms_sessions WHERE token_hash = @t', { t: ['Char', hash] }); }
async function deleteUserSessions(userId, exceptHash) { await run('DELETE FROM dbo.cms_sessions WHERE user_id = @u AND token_hash <> @t', { u: ['Int', userId], t: ['Char', exceptHash || ''] }); }

module.exports = { ensureSchema, slideRows, listItems, getItem, getFilePath, insertItems, updateItem, softDelete, SCHEMA_SQL,
    userByName, countUsers, listUsers, createUser, setPassword, setActive, failLogin, okLogin, logLogin, createSession, sessionUser, deleteSession, deleteUserSessions };