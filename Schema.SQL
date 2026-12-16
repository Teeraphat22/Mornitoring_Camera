-- Monitor CMS — โครงสร้างฐานข้อมูล (Microsoft SQL Server)
-- เปิดใน SQL Server Management Studio (SSMS) → New Query → เลือกฐานข้อมูลที่ต้องการ → Execute (F5)
-- รันซ้ำได้ปลอดภัย: สร้างตารางถ้ายังไม่มี และเพิ่มเฉพาะคอลัมน์ที่ขาด (ไม่แตะข้อมูลเดิม)
-- หมายเหตุ: เซิร์ฟเวอร์ (db.js) ทำสิ่งเดียวกันนี้ให้อัตโนมัติตอนใช้งานครั้งแรก ไฟล์นี้ไว้สำหรับรันเองด้วยมือ/ตรวจสอบ
--
-- ถ้ายังไม่มีฐานข้อมูล ให้สร้างก่อน แล้วเปลี่ยน monitor_cms ให้ตรงกับ MONITOR_DB_NAME ใน .env:
--   CREATE DATABASE monitor_cms;
--   GO
--   USE monitor_cms;
--   GO
--
-- สิทธิ์ที่บัญชี (MONITOR_DB_USER) ต้องมี: db_datareader, db_datawriter และ db_ddladmin (สำหรับสร้างตาราง/คอลัมน์อัตโนมัติ)
--   หรือรันไฟล์นี้ด้วยบัญชีผู้ดูแลก่อน แล้วให้บัญชีของระบบมีแค่ db_datareader + db_datawriter ก็พอ

IF OBJECT_ID(N'dbo.information_improvement_file_path', N'U') IS NULL
CREATE TABLE dbo.information_improvement_file_path (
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
IF COL_LENGTH(N'dbo.information_improvement_file_path', N'start_time') IS NULL
    ALTER TABLE dbo.information_improvement_file_path ADD start_time TIME(0) NULL;
IF COL_LENGTH(N'dbo.information_improvement_file_path', N'end_time') IS NULL
    ALTER TABLE dbo.information_improvement_file_path ADD end_time TIME(0) NULL;
IF COL_LENGTH(N'dbo.information_improvement_file_path', N'days_of_week') IS NULL
    ALTER TABLE dbo.information_improvement_file_path ADD days_of_week VARCHAR(13) NULL;
IF COL_LENGTH(N'dbo.information_improvement_file_path', N'status') IS NULL
    ALTER TABLE dbo.information_improvement_file_path ADD status NVARCHAR(10) NOT NULL CONSTRAINT DF_iifp_status DEFAULT N'publish';
IF COL_LENGTH(N'dbo.information_improvement_file_path', N'show_on_monitor') IS NULL
    ALTER TABLE dbo.information_improvement_file_path ADD show_on_monitor BIT NOT NULL CONSTRAINT DF_iifp_show DEFAULT 1;
IF COL_LENGTH(N'dbo.information_improvement_file_path', N'deleted_at') IS NULL
    ALTER TABLE dbo.information_improvement_file_path ADD deleted_at DATETIME2(0) NULL;
IF COL_LENGTH(N'dbo.information_improvement_file_path', N'deleted_by') IS NULL
    ALTER TABLE dbo.information_improvement_file_path ADD deleted_by NVARCHAR(100) NULL;
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'idx_slide_type_date' AND object_id = OBJECT_ID(N'dbo.information_improvement_file_path'))
    CREATE INDEX idx_slide_type_date ON dbo.information_improvement_file_path (type_slide, start_date, end_date);
GO