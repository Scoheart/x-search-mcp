import { randomBytes, randomUUID, createHmac, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, mkdirSync, openSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { maxSearchDeadlineMs } from './config.js';
import { validateSearchParams } from './search-input.js';
import type { SearchSource } from './tool-contract.js';

const day = 86_400_000;
const retention = 7 * day;
const columns = 'id, query, interval_ms, runs_left, next_run_at, expires_at, last_status';
type Watch = {
  id: string; query: string; interval_ms: number; runs_left: number;
  next_run_at: number; expires_at: number; last_status: string | null;
};
type ClaimedWatch = Pick<Watch, 'id' | 'query'> & { run_deadline_at: number };
type Post = Extract<SearchSource, { kind: 'x_post' }>;
type Evidence = { seq: number; observed_at: number; post_id: string; url: string };
export class InvalidWatchRequest extends Error {}

export function watchDatabasePath() {
  return resolve(process.env.X_SEARCH_EVENTS_DB ?? resolve(homedir(), '.config/x-search-mcp/events/watches.sqlite'));
}

function privateFile(file: string) {
  const directory = dirname(file);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const parent = statSync(directory);
  const uid = process.getuid?.();
  if (!parent.isDirectory() || (uid !== undefined && (parent.mode & 0o077 || parent.uid !== uid))) {
    throw new Error('The watch database requires a private, user-owned directory.');
  }
  const fd = openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || (uid !== undefined && (info.mode & 0o077 || info.uid !== uid))) {
      throw new Error('The watch database must be a private, user-owned file.');
    }
  } finally {
    closeSync(fd);
  }
}

function cursorFor(key: string, seq: number) {
  const position = String(seq);
  const signature = createHmac('sha256', key).update(position).digest('base64url');
  return position + '.' + signature;
}

function parseCursor(key: string, cursor: string) {
  const seq = Number(cursor.split('.')[0]);
  if (!Number.isSafeInteger(seq) || seq < 0) throw new InvalidWatchRequest('Invalid event cursor for this watch.');
  const expected = Buffer.from(cursorFor(key, seq));
  const received = Buffer.from(cursor);
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
    throw new InvalidWatchRequest('Invalid event cursor for this watch.');
  }
  return seq;
}

export class WatchStore {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    privateFile(file);
    this.db = new DatabaseSync(file);
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 1000;
        PRAGMA foreign_keys = ON;
        PRAGMA secure_delete = ON;
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS watches (
          id TEXT PRIMARY KEY, query TEXT NOT NULL, interval_ms INTEGER NOT NULL,
          runs_left INTEGER NOT NULL, next_run_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
          last_status TEXT, cursor_key TEXT NOT NULL, run_deadline_at INTEGER
        ) STRICT;
        CREATE TABLE IF NOT EXISTS evidence (
          seq INTEGER PRIMARY KEY AUTOINCREMENT, watch_id TEXT NOT NULL REFERENCES watches(id) ON DELETE CASCADE,
          observed_at INTEGER NOT NULL, post_id TEXT NOT NULL, url TEXT NOT NULL,
          UNIQUE(watch_id, post_id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS evidence_by_watch ON evidence(watch_id, seq);
      `);
      if (!this.db.prepare('PRAGMA table_info(watches)').all().some(column => column.name === 'run_deadline_at')) {
        this.db.exec('ALTER TABLE watches ADD COLUMN run_deadline_at INTEGER');
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  add(query: string, intervalMinutes: number, runs: number, now = Date.now()): Watch {
    const input = validateSearchParams({ query });
    const interval = intervalMinutes * 60_000;
    if (!Number.isSafeInteger(intervalMinutes) || intervalMinutes < 5 || intervalMinutes > 1440
      || !Number.isSafeInteger(runs) || runs < 1 || runs > 48 || runs * interval > retention) {
      throw new Error('Choose an interval of 5–1440 minutes and 1–48 checks within seven days.');
    }
    this.prune(now);
    const id = randomUUID();
    const watch: Watch = {
      id, query: input.query, interval_ms: interval, runs_left: runs,
      next_run_at: now + interval, expires_at: now + retention, last_status: null,
    };
    const inserted = this.db.prepare(`
      INSERT INTO watches (id, query, interval_ms, runs_left, next_run_at, expires_at, cursor_key)
      SELECT ?, ?, ?, ?, ?, ?, ?
      WHERE (SELECT count(*) FROM watches) < 64
        AND (SELECT count(*) FROM watches WHERE runs_left > 0 AND expires_at > ?) < 8
    `).run(id, watch.query, interval, runs, watch.next_run_at, watch.expires_at, randomBytes(32).toString('hex'), now);
    if (!inserted.changes) throw new Error('Remove an existing watch before adding another.');
    return watch;
  }

  list(now = Date.now()) {
    this.prune(now);
    this.recoverInterruptedRuns(now);
    return this.db.prepare(`SELECT ${columns} FROM watches ORDER BY next_run_at, id`).all() as Watch[];
  }

  remove(id: string) {
    return this.db.prepare('DELETE FROM watches WHERE id = ?').run(id).changes > 0;
  }

  claim(now = Date.now()): ClaimedWatch | undefined {
    this.prune(now);
    this.recoverInterruptedRuns(now);
    return this.db.prepare(`
      UPDATE watches SET runs_left = runs_left - 1, next_run_at = ? + interval_ms,
        last_status = 'running', run_deadline_at = ?
      WHERE id = (SELECT id FROM watches WHERE runs_left > 0 AND next_run_at <= ? AND expires_at > ? AND run_deadline_at IS NULL
        ORDER BY next_run_at, id LIMIT 1)
      RETURNING id, query, run_deadline_at
    `).get(now, now + maxSearchDeadlineMs, now, now) as ClaimedWatch | undefined;
  }

  finish(watch: ClaimedWatch, status: string, posts: readonly Post[] = [], now = Date.now()) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const finished = this.db.prepare(`
        UPDATE watches SET last_status = ?, run_deadline_at = NULL WHERE id = ? AND run_deadline_at = ?
      `).run(status, watch.id, watch.run_deadline_at);
      if (finished.changes) {
        const insert = this.db.prepare(`
          INSERT INTO evidence (watch_id, observed_at, post_id, url) VALUES (?, ?, ?, ?)
          ON CONFLICT(watch_id, post_id) DO NOTHING
        `);
        for (const post of posts.slice(0, 8)) insert.run(watch.id, now, post.post_id, post.url);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  poll(id: string, cursor: string | null, maxEvents: number, maxAgeMs?: number, now = Date.now()) {
    const watch = this.db.prepare('SELECT cursor_key FROM watches WHERE id = ? AND expires_at > ?')
      .get(id, now - retention) as { cursor_key: string } | undefined;
    if (!watch) throw new InvalidWatchRequest('Unknown or removed watch.');

    const latest = this.db.prepare('SELECT coalesce(max(seq), 0) AS seq FROM evidence WHERE watch_id = ?')
      .get(id) as { seq: number };
    if (cursor === null) return { rows: [], cursor: cursorFor(watch.cursor_key, latest.seq), truncated: false, hasMore: false };
    const position = parseCursor(watch.cursor_key, cursor);
    if (position > latest.seq) throw new InvalidWatchRequest('Invalid event cursor for this watch.');
    const ageFloor = now - Math.min(maxAgeMs ?? retention, retention);
    const skipped = this.db.prepare(`
      SELECT coalesce(max(seq), 0) AS seq FROM evidence
      WHERE watch_id = ? AND seq > ? AND seq <= ? AND observed_at < ?
    `).get(id, position, latest.seq, ageFloor) as { seq: number };
    const start = Math.max(position, skipped.seq);
    const rows = this.db.prepare(`
      SELECT seq, observed_at, post_id, url FROM evidence WHERE watch_id = ? AND seq > ? AND seq <= ?
      ORDER BY seq LIMIT ?
    `).all(id, start, latest.seq, maxEvents + 1) as Evidence[];
    const hasMore = rows.length > maxEvents;
    if (hasMore) rows.pop();
    return {
      rows, hasMore, truncated: start > position,
      cursor: cursorFor(watch.cursor_key, hasMore ? rows.at(-1)!.seq : latest.seq),
    };
  }

  private recoverInterruptedRuns(now: number) {
    this.db.prepare(`
      UPDATE watches SET last_status = 'interrupted', run_deadline_at = NULL
      WHERE last_status = 'running' AND (run_deadline_at IS NULL OR run_deadline_at <= ?)
    `).run(now);
  }

  private prune(now: number) {
    this.db.prepare('DELETE FROM watches WHERE expires_at <= ?').run(now - retention);
  }

  close() { this.db.close(); }
}
