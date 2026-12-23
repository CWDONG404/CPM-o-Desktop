import type Database from 'better-sqlite3';

/**
 * v37：MiniCPM-o 前台协议收敛到 semantic-v5，配置默认值改成 v5 配方（builtin-duplex-v5）。
 *
 * ① 老库里「从未被用户改过」的种子行（version=1）且值仍等于旧默认 → 换成新默认：
 *    - standaloneEnabled false → true
 *    - queryTaskProgressEnabled false → true
 *    - contentBlockEnabled false → true
 *    - timeEnabled false → true
 *    - memoryRetrieveEnabled true → false
 *    - cardEventEnabled false → true
 *    用户改过的值（version>1）一律保持不动（与 v22 同口径）。
 * ② 已保存条目（o5-adapter.savedEndpoints）里残留的旧方言（semantic-v3 / semantic-v4 / realtime-plain）
 *    归一成 semantic-v5，并去掉旧本机音频快照字段（systemRefAudioPath / ttsPromptAudioPath）——
 *    semantic-v5 通过 ref_audio_lang 选择音色，不上传本机参考音频。条目其余字段与顺序保持不变。
 *    被动改过的行版本号 +1 并记一条 config_history。
 */
const O5 = 'o5-adapter';
const LEGACY_DIALECTS: ReadonlySet<string> = new Set(['semantic-v3', 'semantic-v4', 'realtime-plain']);
const LEGACY_AUDIO_FIELDS = ['systemRefAudioPath', 'ttsPromptAudioPath'] as const;

/** 旧默认 → 新默认（值按 JSON 文本比较，与 configs.value_json 同源）。 */
const DEFAULT_MIGRATIONS: ReadonlyArray<{ key: string; from: string; to: string }> = [
  { key: 'standaloneEnabled', from: 'false', to: 'true' },
  { key: 'queryTaskProgressEnabled', from: 'false', to: 'true' },
  { key: 'contentBlockEnabled', from: 'false', to: 'true' },
  { key: 'timeEnabled', from: 'false', to: 'true' },
  { key: 'memoryRetrieveEnabled', from: 'true', to: 'false' },
  { key: 'cardEventEnabled', from: 'false', to: 'true' },
];

export function migrateV37O5V5(db: Database.Database, log: (line: string) => void = () => {}): void {
  const hasConfigs = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'configs'").get() !== undefined;
  if (!hasConfigs) return;
  const history = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'config_history'").get() !== undefined;
  const now = Date.now();
  const changedDefaults: string[] = [];
  const updateDefault = db.prepare(
    `UPDATE configs SET value_json = ?, updated_at = ? WHERE namespace = ? AND key = ? AND value_json = ? AND version = 1`,
  );
  for (const item of DEFAULT_MIGRATIONS) {
    const result = updateDefault.run(item.to, now, O5, item.key, item.from);
    if (result.changes > 0) changedDefaults.push(`${item.key}（${item.from} → ${item.to}）`);
  }
  if (changedDefaults.length > 0) {
    log(`[migrate] v37：o5-adapter 旧默认种子换成 semantic-v5 配方默认：${changedDefaults.join('、')}`);
  }

  const row = db.prepare('SELECT value_json, version, updated_at FROM configs WHERE namespace = ? AND key = ?').get(O5, 'savedEndpoints') as
    | { value_json: string; version: number; updated_at: number }
    | undefined;
  if (row === undefined) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.value_json);
  } catch {
    return;
  }
  if (!Array.isArray(parsed)) return;
  let changed = false;
  const next = parsed.map((entry) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return entry;
    const record = { ...(entry as Record<string, unknown>) };
    let entryChanged = false;
    if (typeof record.dialect === 'string' && LEGACY_DIALECTS.has(record.dialect)) {
      record.dialect = 'semantic-v5';
      entryChanged = true;
    }
    for (const key of LEGACY_AUDIO_FIELDS) {
      if (key in record) {
        delete record[key];
        entryChanged = true;
      }
    }
    if (!entryChanged) return entry;
    changed = true;
    return record;
  });
  if (!changed) return;
  const nextJson = JSON.stringify(next);
  const version = row.version + 1;
  if (history) {
    const kept = db
      .prepare('SELECT 1 FROM config_history WHERE namespace = ? AND key = ? AND version = ? AND value_json = ?')
      .get(O5, 'savedEndpoints', row.version, row.value_json);
    if (kept === undefined) {
      db.prepare('INSERT INTO config_history (namespace, key, value_json, version, changed_at) VALUES (?, ?, ?, ?, ?)').run(
        O5,
        'savedEndpoints',
        row.value_json,
        row.version,
        Math.min(row.updated_at, now),
      );
    }
  }
  db.prepare('UPDATE configs SET value_json = ?, version = ?, updated_at = ? WHERE namespace = ? AND key = ?').run(
    nextJson,
    version,
    now,
    O5,
    'savedEndpoints',
  );
  if (history) {
    db.prepare('INSERT INTO config_history (namespace, key, value_json, version, changed_at) VALUES (?, ?, ?, ?, ?)').run(
      O5,
      'savedEndpoints',
      nextJson,
      version,
      now,
    );
  }
  log(`[migrate] v37：o5-adapter.savedEndpoints 旧方言条目归一为 semantic-v5（版本 ${row.version} → ${version}；旧值留在配置历史）`);
}

/** 只跑过别的开发线（库版本已 ≥37 却没有执行 v37）时补跑：旧默认种子行或旧方言保存条目仍在。 */
export function v37O5V5Missed(db: Database.Database): boolean {
  const hasConfigs = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'configs'").get() !== undefined;
  if (!hasConfigs) return false;
  for (const item of DEFAULT_MIGRATIONS) {
    const hit = db
      .prepare('SELECT 1 FROM configs WHERE namespace = ? AND key = ? AND value_json = ? AND version = 1')
      .get(O5, item.key, item.from);
    if (hit !== undefined) return true;
  }
  const row = db.prepare('SELECT value_json FROM configs WHERE namespace = ? AND key = ?').get(O5, 'savedEndpoints') as { value_json: string } | undefined;
  if (row === undefined) return false;
  try {
    const parsed: unknown = JSON.parse(row.value_json);
    if (!Array.isArray(parsed)) return false;
    return parsed.some((entry) => {
      if (typeof entry !== 'object' || entry === null) return false;
      const record = entry as Record<string, unknown>;
      return (typeof record.dialect === 'string' && LEGACY_DIALECTS.has(record.dialect)) ||
        LEGACY_AUDIO_FIELDS.some((key) => key in record);
    });
  } catch {
    return false;
  }
}
