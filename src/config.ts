import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { Config, AuthMode, ReasoningEffort } from './types.js';

// Load explicit env file if configured
if (process.env.X_SEARCH_ENV_FILE) {
  const envFilePath = path.resolve(process.env.X_SEARCH_ENV_FILE);
  if (fs.existsSync(envFilePath)) {
    try {
      process.loadEnvFile(envFilePath);
    } catch (err: any) {
      throw new Error(`Failed to load environment file from ${envFilePath}: ${err.message}`);
    }
  } else {
    throw new Error(`Specified X_SEARCH_ENV_FILE does not exist: ${envFilePath}`);
  }
}

/**
 * Resolve xAI API Key from environment variable or key file.
 * Direct XAI_API_KEY has precedence over XAI_API_KEY_FILE.
 */
export function getApiKey(): string | null {
  if (process.env.XAI_API_KEY && process.env.XAI_API_KEY.trim()) {
    return process.env.XAI_API_KEY.trim();
  }

  if (process.env.XAI_API_KEY_FILE) {
    const keyFilePath = path.resolve(process.env.XAI_API_KEY_FILE);
    if (fs.existsSync(keyFilePath)) {
      try {
        const fileContent = fs.readFileSync(keyFilePath, 'utf8').trim();
        if (fileContent) {
          return fileContent;
        }
      } catch (err: any) {
        throw new Error(`Failed to read XAI_API_KEY_FILE at ${keyFilePath}: ${err.message}`);
      }
    }
  }

  return null;
}

function parseBoundedInt(val: string | undefined, name: string, min: number, max: number, defaultVal: number): number {
  if (val === undefined || val === null || val === '') {
    return defaultVal;
  }
  const parsed = Number(val);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`Configuration error: ${name} must be an integer between ${min} and ${max}, got: ${val}`);
  }
  return parsed;
}

function parseAuthMode(val: string | undefined): AuthMode {
  const mode = (val || 'auto') as AuthMode;
  if (!['auto', 'api_key', 'oauth'].includes(mode)) {
    throw new Error(`Configuration error: X_SEARCH_AUTH_MODE must be one of 'auto', 'api_key', 'oauth', got: ${mode}`);
  }
  return mode;
}

function parseLogMode(value = 'metadata'): Config['logMode'] {
  if (value === 'off' || value === 'metadata' || value === 'debug') return value;
  throw new Error('X_SEARCH_LOG must be off, metadata, or debug.');
}

export function loadAppsMode(): 'on' | 'off' {
  const mode = process.env.X_SEARCH_APPS?.trim().toLowerCase() || 'off';
  if (mode === 'on' || mode === 'off') return mode;
  throw new Error('X_SEARCH_APPS must be on or off.');
}

function parseReasoningEffort(val: string | undefined): ReasoningEffort | undefined {
  if (!val) return undefined;
  const effort = String(val).toLowerCase() as ReasoningEffort;
  if (!['low', 'medium', 'high', 'xhigh'].includes(effort)) {
    throw new Error(`Configuration error: X_SEARCH_REASONING_EFFORT must be one of 'low', 'medium', 'high', 'xhigh', got: ${val}`);
  }
  return effort;
}

export const maxSearchDeadlineMs = 600_000;

export function loadConfig({ managed = false }: { managed?: boolean } = {}): Config {
  const defaultAuthDir = path.join(os.homedir(), '.config', 'x-search-mcp');
  const defaultAuthFile = path.join(defaultAuthDir, 'auth.json');
  const authFile = process.env.X_SEARCH_AUTH_FILE
    ? path.resolve(process.env.X_SEARCH_AUTH_FILE)
    : defaultAuthFile;

  return {
    authMode: managed ? 'api_key' : parseAuthMode(process.env.X_SEARCH_AUTH_MODE),
    authFile,
    authDir: path.dirname(authFile),
    oauthClientId: process.env.XAI_OAUTH_CLIENT_ID || 'b1a00492-073a-47ea-816f-4c329264a828',
    model: process.env.X_SEARCH_MODEL || 'grok-4.5',
    deadlineMs: parseBoundedInt(process.env.X_SEARCH_DEADLINE_MS, 'X_SEARCH_DEADLINE_MS', 100, maxSearchDeadlineMs, 90_000),
    maxResponseBytes: parseBoundedInt(process.env.X_SEARCH_MAX_RESPONSE_BYTES, 'X_SEARCH_MAX_RESPONSE_BYTES', 1024, 16_777_216, 2_097_152),
    maxTurns: parseBoundedInt(process.env.X_SEARCH_MAX_TURNS, 'X_SEARCH_MAX_TURNS', 1, 20, 4),
    reasoningEffort: parseReasoningEffort(process.env.X_SEARCH_REASONING_EFFORT),
    apiKey: managed ? null : getApiKey(),
    logMode: managed ? 'off' : parseLogMode(process.env.X_SEARCH_LOG),
    logDir: process.env.X_SEARCH_LOG_DIR
      ? path.resolve(process.env.X_SEARCH_LOG_DIR)
      : path.join(defaultAuthDir, 'logs'),
    logKeep: parseBoundedInt(process.env.X_SEARCH_LOG_KEEP, 'X_SEARCH_LOG_KEEP', 1, 10000, 100),
    logMaxBytes: parseBoundedInt(process.env.X_SEARCH_LOG_MAX_BYTES, 'X_SEARCH_LOG_MAX_BYTES', 4096, 1_048_576, 65_536),
    logTotalBytes: parseBoundedInt(process.env.X_SEARCH_LOG_TOTAL_BYTES, 'X_SEARCH_LOG_TOTAL_BYTES', 65_536, 268_435_456, 33_554_432),
  };
}
