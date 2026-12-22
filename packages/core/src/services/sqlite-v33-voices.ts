import type Database from 'better-sqlite3';

/**
 * v33 音色库（plugins/voice-library）：每行一个用户音色，文件在 <数据根>/voices/<sha256>.wav（统一 16 kHz 单声道 PCM16 WAV）。
 * - id = v_ + sha256 前 16 位（o5-adapter.voice 存它）；sha256 唯一（同一段声音只存一份）；
 * - source = import（导入本机音频）/ record（麦克风录一段）；随包音色不进表（由插件按随包目录虚拟列出）。
 */
export function migrateV33Voices(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS voices (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    source TEXT NOT NULL,
    sha256 TEXT NOT NULL UNIQUE,
    file TEXT NOT NULL,
    duration_ms INTEGER NOT NULL,
    bytes INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_voices_created ON voices(created_at);`);
}

/** 只跑过别的开发线（库版本已 ≥33 却没有 voices 表）时补跑。 */
export function v33VoicesMissed(db: Database.Database): boolean {
  return !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'voices'").get();
}
