import type { SQLiteDatabase } from 'expo-sqlite';

export type SqlBindValue = string | number | boolean | null | Uint8Array;

export interface SqliteRunResult {
  changes: number;
  lastInsertRowId: number;
}

/**
 * Minimal async SQLite contract matching expo-sqlite's SQLiteDatabase API
 * so repositories can run against native Expo SQLite or in-memory test adapters.
 */
export interface SqliteLike {
  execAsync(source: string): Promise<void>;
  runAsync(source: string): Promise<SqliteRunResult>;
  runAsync(source: string, params: SqlBindValue[]): Promise<SqliteRunResult>;
  getAllAsync<T>(source: string): Promise<T[]>;
  getAllAsync<T>(source: string, params: SqlBindValue[]): Promise<T[]>;
  getFirstAsync<T>(source: string): Promise<T | null>;
  getFirstAsync<T>(source: string, params: SqlBindValue[]): Promise<T | null>;
  withTransactionAsync(task: () => Promise<void>): Promise<void>;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schedule_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  default_class_min INTEGER NOT NULL DEFAULT 50,
  default_break_min INTEGER NOT NULL DEFAULT 10,
  is_default INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS time_blocks (
  id TEXT PRIMARY KEY,
  template_id TEXT NOT NULL REFERENCES schedule_templates(id) ON DELETE CASCADE,
  section_group TEXT NOT NULL,
  block_type TEXT NOT NULL,
  slot_index INTEGER,
  title TEXT NOT NULL,
  start_min INTEGER NOT NULL,
  end_min INTEGER NOT NULL,
  sort_order INTEGER NOT NULL,
  start_bell_sound TEXT,
  end_bell_sound TEXT
);

CREATE TABLE IF NOT EXISTS weekday_template_map (
  day_of_week INTEGER PRIMARY KEY,
  template_id TEXT NOT NULL REFERENCES schedule_templates(id)
);

CREATE TABLE IF NOT EXISTS weekly_assignments (
  id TEXT PRIMARY KEY,
  day_of_week INTEGER NOT NULL,
  slot_index INTEGER NOT NULL,
  subject TEXT NOT NULL,
  task_detail TEXT,
  syllabus_item_id TEXT,
  source_ref TEXT,
  color_hex TEXT NOT NULL,
  UNIQUE(day_of_week, slot_index)
);

CREATE TABLE IF NOT EXISTS attendance_logs (
  id TEXT PRIMARY KEY,
  date_str TEXT NOT NULL,
  day_of_week INTEGER NOT NULL,
  slot_index INTEGER NOT NULL,
  subject TEXT NOT NULL,
  checked_in_at INTEGER,
  late_minutes INTEGER DEFAULT 0,
  completion_status TEXT NOT NULL,
  note TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS schedule_snapshots (
  id TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS app_preferences (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE INDEX IF NOT EXISTS idx_time_blocks_template_sort
  ON time_blocks(template_id, sort_order);

CREATE INDEX IF NOT EXISTS idx_attendance_logs_date_slot
  ON attendance_logs(date_str, slot_index);

CREATE INDEX IF NOT EXISTS idx_schedule_snapshots_created
  ON schedule_snapshots(created_at DESC);
`;

/**
 * Enables foreign key enforcement and creates all local SQLite schema tables idempotently.
 */
export async function initDatabase(db: SqliteLike): Promise<void> {
  await db.execAsync('PRAGMA foreign_keys = ON;');
  await db.execAsync(SCHEMA_SQL);
}

/**
 * Opens the local Expo SQLite database and initializes the schema.
 */
export async function openAppDatabase(dbName = 'class_begin.db'): Promise<SqliteLike> {
  // Dynamic import avoids loading native Expo modules in Node/Jest test environments.
  const sqlite = await import('expo-sqlite');
  const nativeDb: SQLiteDatabase = await sqlite.openDatabaseAsync(dbName);
  const db: SqliteLike = nativeDb;
  await initDatabase(db);
  return db;
}
