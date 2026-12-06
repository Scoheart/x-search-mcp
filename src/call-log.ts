import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.js';
import type { CallLogEntry } from './types.js';

const SENSITIVE_KEYS = new Set([
  'authorization',
  'proxy-authorization',
  'access_token',
  'refresh_token',
  'id_token',
  'api_key',
  'apikey',
  'token',
  'secret',
  'password',
  'client_secret',
]);

const BEARER = /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const XAI_KEY = /xai-[A-Za-z0-9_-]{16,}/g;

function redactText(value: string): string {
  return value.replace(BEARER, 'Bearer [redacted]').replace(XAI_KEY, 'xai-[redacted]');
}

function redactLogError(error: CallLogEntry['error']): CallLogEntry['error'] {
  return error && { code: redactText(error.code), message: redactText(error.message), status: error.status };
}

/**
 * Remove credential-shaped values before a call log is written.
 * Post text is preserved; only known secret keys and token formats are replaced.
 */
export function redactForLog(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') {
    return redactText(value);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return '[circular]';
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactForLog(item, seen));
  }
  const output: Record<string, unknown> = Object.create(null);
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    output[key] = SENSITIVE_KEYS.has(key.toLowerCase()) ? '[redacted]' : redactForLog(item, seen);
  }
  return output;
}

export function boundForLog(value: unknown, maxBytes: number): { value: unknown; truncated: boolean; bytes: number } {
  let json: string;
  try {
    json = JSON.stringify(value);
  } catch {
    json = JSON.stringify(String(value));
  }
  const bytes = Buffer.byteLength(json);
  if (bytes <= maxBytes) {
    return { value, truncated: false, bytes };
  }
  const preview = Buffer.from(json).subarray(0, Math.min(maxBytes, 65536)).toString('utf8');
  return {
    value: { truncated: true, bytes, preview },
    truncated: true,
    bytes,
  };
}

function stamp(): string {
  return new Date().toISOString().replace(/[-:]/g, '').replace('.', '');
}

async function callLogPaths(dir: string): Promise<string[]> {
  try {
    const names = await fs.promises.readdir(dir);
    return names.filter(name => /^call-.*\.json$/.test(name)).map(name => path.join(dir, name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

async function recentCallLogFiles(paths: string[]) {
  const files = await Promise.all(paths.map(async file => {
    try {
      const stat = await fs.promises.lstat(file);
      return stat.isFile() ? { file, bytes: stat.size, mtimeMs: stat.mtimeMs } : null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }));
  return files.filter(file => file !== null).sort((left, right) => right.mtimeMs - left.mtimeMs);
}

async function pruneCallLogs(dir: string, keep: number, totalBytes: number): Promise<void> {
  const ranked = await recentCallLogFiles(await callLogPaths(dir));
  let bytes = 0;
  let count = 0;
  const expired: string[] = [];
  for (const item of ranked) {
    if (count < keep && bytes + item.bytes <= totalBytes) {
      bytes += item.bytes;
      count++;
    } else {
      expired.push(item.file);
    }
  }
  await Promise.all(expired.map(file => fs.promises.rm(file, { force: true })));
}

/**
 * Persist search timings and counts. Capture request and upstream bodies in debug mode.
 * Returns the log path, or null when logging is disabled or the write fails.
 * A write failure must not replace the original search error.
 */
export async function writeCallLog(entry: CallLogEntry): Promise<string | null> {
  const config = loadConfig();
  if (config.logMode === 'off') return null;
  const record = {
    schema_version: 2 as const,
    id: `call-${stamp()}-${crypto.randomBytes(3).toString('hex')}`,
    started_at: entry.started_at,
    completed_at: new Date().toISOString(),
    elapsed_ms: entry.elapsed_ms,
    endpoint: entry.endpoint,
    model: entry.model,
    credential_source: entry.credential_source,
    billing_mode: entry.billing_mode,
    requests: entry.attempts.length,
    x_search_calls: entry.x_search_calls ?? null,
    attempts: entry.attempts.map(attempt => ({
      http_status: attempt.http_status, error: redactLogError(attempt.error),
    })),
    outcome: entry.outcome,
    error: redactLogError(entry.error),
  };
  let serialized = JSON.stringify(record);
  if (config.logMode === 'debug') {
    const debug = {
      query: redactText(entry.query),
      request: redactForLog(entry.request),
      responses: entry.attempts.map(attempt => boundForLog(redactForLog(attempt.raw_response), config.logMaxBytes)),
    };
    const bounded = boundForLog(debug, Math.min(config.logMaxBytes, config.logTotalBytes / 4));
    serialized = JSON.stringify({ ...record, debug: bounded.value });
  }

  const dir = config.logDir;
  const filename = `${record.id}.json`;
  const destination = path.join(dir, filename);
  const temporary = path.join(dir, `.${filename}.${process.pid}.tmp`);
  try {
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.promises.writeFile(temporary, serialized, { mode: 0o600 });
    await fs.promises.chmod(temporary, 0o600);
    await fs.promises.rename(temporary, destination);
  } catch (error) {
    const message = error instanceof Error ? redactText(error.message) : 'failed to write call log';
    console.error(`x-search-mcp call_log_error=${message}`);
    await fs.promises.rm(temporary, { force: true }).catch(() => undefined);
    return null;
  }
  try {
    await pruneCallLogs(dir, config.logKeep, config.logTotalBytes);
  } catch (error) {
    const message = error instanceof Error ? redactText(error.message) : 'failed to prune call logs';
    console.error(`x-search-mcp call_log_prune_error=${message}`);
  }
  return destination;
}

export async function listCallLogs(limit = 20) {
  const config = loadConfig();
  const bounded = Math.max(1, Math.min(limit, 100));
  const ranked = await recentCallLogFiles(await callLogPaths(config.logDir));
  return {
    mode: config.logMode,
    directory: config.logDir,
    keep: config.logKeep,
    total_bytes_limit: config.logTotalBytes,
    files: ranked.slice(0, bounded).map(({ file, bytes, mtimeMs }) =>
      ({ file, bytes, mtime: new Date(mtimeMs).toISOString() })),
  };
}
