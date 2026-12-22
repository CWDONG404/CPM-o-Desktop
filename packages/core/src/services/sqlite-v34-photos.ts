import type Database from 'better-sqlite3';

/**
 * v34 照片（plugins/photo-album，前台 take_photo 拍下的高清照片）：每行一张，文件在 <数据根>/photos/<会话目录>/<id>.jpg。
 * - id = ph_ + 16 位随机十六进制；file 存相对 photos 根的路径（<会话目录>/<id>.jpg，会话目录 = 会话号或 _none）；
 * - session_id 可空（不在会话里拍的）；删会话时随会话一起删（interaction-bridge forgetDeletedSessions）。
 */
export function migrateV34Photos(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS photos (
    id TEXT PRIMARY KEY,
    session_id TEXT,
    file TEXT NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    bytes INTEGER NOT NULL,
    mime_type TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_photos_created ON photos(created_at);
  CREATE INDEX IF NOT EXISTS idx_photos_session ON photos(session_id, created_at);`);
}

/** 只跑过别的开发线（库版本已 ≥34 却没有 photos 表）时补跑。 */
export function v34PhotosMissed(db: Database.Database): boolean {
  return !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'photos'").get();
}
