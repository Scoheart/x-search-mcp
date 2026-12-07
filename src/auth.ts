import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import lockfile from 'proper-lockfile';
import { sendHttpRequest, HttpError, abortError, type SendHttpResponse } from './http.js';
import { loadConfig } from './config.js';
import type { AuthRecord, AuthStatus, DiscoveryMetadata } from './types.js';

const DISCOVERY_URL = 'https://auth.x.ai/.well-known/openid-configuration';
const DEFAULT_SCOPE = 'openid profile email offline_access grok-cli:access api:access';
const maxDateMilliseconds = 8.64e15;
const LOCK_OPTIONS = {
  realpath: false,
  stale: 60000,
  update: 10000,
  retries: {
    retries: 100,
    minTimeout: 100,
    maxTimeout: 500,
    factor: 1.1,
  },
};

function throwIfCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal);
}

/** Keep the cross-process lease, but own its retry timers so a cancelled waiter stops. */
async function acquireAuthLock(file: string, signal?: AbortSignal): Promise<() => Promise<void>> {
  for (let attempt = 0; ; attempt++) {
    throwIfCancelled(signal);
    let release: () => Promise<void>;
    try {
      release = await lockfile.lock(file, { ...LOCK_OPTIONS, retries: 0 });
    } catch (error) {
      throwIfCancelled(signal);
      if ((error as NodeJS.ErrnoException).code !== 'ELOCKED' || attempt >= LOCK_OPTIONS.retries.retries) throw error;
      const wait = Math.min(LOCK_OPTIONS.retries.maxTimeout,
        LOCK_OPTIONS.retries.minTimeout * LOCK_OPTIONS.retries.factor ** attempt);
      try { await delay(wait, undefined, { signal }); } catch (error) {
        throwIfCancelled(signal);
        throw error;
      }
      continue;
    }
    if (signal?.aborted) {
      await release();
      throwIfCancelled(signal);
    }
    return release;
  }
}

/**
 * Validate that an OAuth URL is secure and points strictly to an authorized x.ai domain.
 */
export function validateOAuthUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid OAuth endpoint URL: ${rawUrl}`);
  }

  if (parsed.protocol !== 'https:') {
    throw new Error(`OAuth endpoint must use HTTPS: ${rawUrl}`);
  }

  const hostname = parsed.hostname.toLowerCase();
  const isValidHost = hostname === 'x.ai' || hostname.endsWith('.x.ai');
  if (!isValidHost) {
    throw new Error(`OAuth endpoint host must be x.ai or a subdomain of x.ai: ${parsed.hostname}`);
  }

  if (parsed.username || parsed.password) {
    throw new Error('OAuth endpoint URL must not contain user credentials');
  }

  if (parsed.port && parsed.port !== '443') {
    throw new Error(`OAuth endpoint must use default HTTPS port 443, got port: ${parsed.port}`);
  }

  return parsed;
}

/**
 * Fetch and validate OIDC discovery metadata from x.ai.
 */
export async function getDiscoveryMetadata(signal?: AbortSignal): Promise<DiscoveryMetadata> {
  validateOAuthUrl(DISCOVERY_URL);
  const res = await sendHttpRequest({
    url: DISCOVERY_URL,
    method: 'GET',
    signal,
    timeoutMs: 30_000,
  });

  const data = typeof res.data === 'object' && res.data !== null ? res.data as Record<string, unknown> : {};
  const tokenEndpoint = data.token_endpoint || 'https://auth.x.ai/oauth2/token';
  const deviceEndpoint = data.device_authorization_endpoint || 'https://auth.x.ai/oauth2/device/code';
  if (typeof tokenEndpoint !== 'string' || typeof deviceEndpoint !== 'string') {
    throw new HttpError('INVALID_OAUTH_DISCOVERY', 'xAI returned invalid OAuth endpoints.');
  }
  validateOAuthUrl(tokenEndpoint);
  validateOAuthUrl(deviceEndpoint);

  return {
    token_endpoint: tokenEndpoint,
    device_authorization_endpoint: deviceEndpoint,
  };
}

/**
 * Extract expiry timestamp from JWT payload exp claim.
 * Note: Decoding the JWT payload is only used to extract the expiry timestamp;
 * it is NOT cryptographic verification of the token signature.
 */
export function extractJwtExpiry(jwtToken: string | undefined): number | null {
  if (!jwtToken || typeof jwtToken !== 'string') return null;
  const parts = jwtToken.split('.');
  if (parts.length !== 3) return null;

  try {
    const payloadJson = Buffer.from(parts[1], 'base64url').toString('utf8');
    const payload = JSON.parse(payloadJson);
    if (typeof payload.exp === 'number') {
      const expiry = payload.exp * 1000;
      if (expiry > 0 && expiry <= maxDateMilliseconds) return expiry;
    }
  } catch {
    // Return null if unparseable
  }
  return null;
}

function ensureAuthFileExists(authFilePath: string): void {
  const dir = path.dirname(authFilePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  if (!fs.existsSync(authFilePath)) {
    fs.writeFileSync(authFilePath, '', { flag: 'a', mode: 0o600 });
  } else {
    try {
      fs.chmodSync(authFilePath, 0o600);
    } catch {
      // Best effort chmod
    }
  }
}

export function saveAuthDataAtomic(authFilePath: string, data: AuthRecord): void {
  const dir = path.dirname(authFilePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const randomSuffix = crypto.randomBytes(8).toString('hex');
  const tempFilePath = path.join(dir, `.auth.${Date.now()}.${randomSuffix}.tmp`);

  const content = JSON.stringify(data, null, 2);
  try {
    fs.writeFileSync(tempFilePath, content, { mode: 0o600, encoding: 'utf8' });
    fs.renameSync(tempFilePath, authFilePath);
  } catch (error) {
    try {
      fs.rmSync(tempFilePath, { force: true });
    } catch {
      // Preserve the original write error.
    }
    throw error;
  }

  try {
    fs.chmodSync(authFilePath, 0o600);
  } catch {
    // Best effort
  }
}

export function readAuthData(authFilePath: string): AuthRecord | null {
  if (!fs.existsSync(authFilePath)) {
    return null;
  }
  try {
    const raw = fs.readFileSync(authFilePath, 'utf8');
    if (!raw.trim()) return null;
    return JSON.parse(raw) as AuthRecord;
  } catch {
    return null;
  }
}

export function oauthRequired(reason: string, status: number | null = null): HttpError {
  return new HttpError('AUTH_REQUIRED', reason + ' Run "x-search-mcp auth login" to authorize a Grok subscription.', status);
}

function oauthErrorCode(error: unknown): string | undefined {
  if (!(error instanceof HttpError) || !error.data || typeof error.data !== 'object' || !('error' in error.data)) return;
  if (typeof error.data.error === 'string') return error.data.error;
}

function invalidDeviceResponse(): HttpError {
  return new HttpError('DEVICE_LOGIN_INVALID_RESPONSE', 'xAI returned invalid device authorization data.');
}

function isOAuthToken(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !/[\s\x00-\x1f\x7f]/.test(value);
}

function parseTokenGrant(payload: unknown, invalidResponse: () => HttpError): Pick<AuthRecord, 'tokens' | 'expires_at'> {
  if (!payload || typeof payload !== 'object') throw invalidResponse();
  const data = payload as Record<string, unknown>;
  const accessToken = data.access_token;
  const refreshToken = data.refresh_token ?? '';
  if (!isOAuthToken(accessToken) || (refreshToken !== '' && !isOAuthToken(refreshToken))) {
    throw invalidResponse();
  }

  const now = Date.now();
  const rawSeconds = data.expires_in;
  let expiresAt: number;
  if (rawSeconds === undefined || rawSeconds === null) {
    expiresAt = extractJwtExpiry(accessToken) ?? now + 3_600_000;
  } else {
    const seconds = typeof rawSeconds === 'string' && /^\d+(?:\.\d+)?$/.test(rawSeconds.trim())
      ? Number(rawSeconds) : rawSeconds;
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) throw invalidResponse();
    expiresAt = now + seconds * 1000;
  }
  if (expiresAt <= now || expiresAt > maxDateMilliseconds) throw invalidResponse();

  return {
    tokens: { access_token: accessToken, ...(refreshToken ? { refresh_token: refreshToken } : {}) },
    expires_at: expiresAt,
  };
}

function verifyBrowserUrl(value: unknown, deviceCode: string): string {
  if (typeof value === 'string') {
    try {
      const url = validateOAuthUrl(value);
      if (!url.href.includes(deviceCode) && !url.href.includes(encodeURIComponent(deviceCode))
        && !url.searchParams.has('device_code')) return url.href;
    } catch {
      // The issuer's invalid URL may contain data that should stay out of the tool response.
    }
  }
  throw invalidDeviceResponse();
}

/** Share the same device grant between CLI and stdio. The polling code stays in this closure. */
export async function startDeviceFlow(signal?: AbortSignal) {
  const config = loadConfig();
  const previousAuth = JSON.stringify(readAuthData(config.authFile));
  const discovery = await getDiscoveryMetadata(signal);

  const deviceParams = new URLSearchParams({
    client_id: config.oauthClientId,
    scope: DEFAULT_SCOPE,
  });

  const deviceRes = await sendHttpRequest({
    url: discovery.device_authorization_endpoint,
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: deviceParams.toString(),
    signal,
    timeoutMs: 30_000,
  });

  const deviceData = deviceRes.data;
  if (!deviceData || typeof deviceData !== 'object' || Array.isArray(deviceData)) throw invalidDeviceResponse();
  const {
    device_code: deviceCode,
    user_code: userCode,
    verification_uri: verificationUri,
    verification_uri_complete: verificationUriComplete,
    expires_in: expiresIn = 600,
    interval: pollInterval = 5,
  } = deviceData as Record<string, unknown>;
  if (typeof deviceCode !== 'string' || !deviceCode
    || typeof userCode !== 'string' || !userCode.trim() || userCode === deviceCode || /[\x00-\x1f\x7f]/.test(userCode)
    || typeof expiresIn !== 'number' || !Number.isSafeInteger(expiresIn) || expiresIn <= 0 || expiresIn * 1000 > 2_147_483_647
    || typeof pollInterval !== 'number' || !Number.isSafeInteger(pollInterval) || pollInterval <= 0) {
    throw invalidDeviceResponse();
  }

  const expiresAt = Date.now() + expiresIn * 1000;
  const initialIntervalMs = pollInterval * 1000;
  const prompt = {
    verification_uri: verifyBrowserUrl(verificationUri, deviceCode),
    ...(verificationUriComplete
      ? { verification_uri_complete: verifyBrowserUrl(verificationUriComplete, deviceCode) } : {}),
    user_code: userCode as string,
    expires_at: new Date(expiresAt).toISOString(),
  };
  const tokenParams = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    client_id: config.oauthClientId,
    device_code: deviceCode,
  });

  async function waitForAuthorization(): Promise<void> {
    let intervalMs = initialIntervalMs;
    for (;;) {
      const remainingMs = expiresAt - Date.now();
      if (remainingMs <= 0) break;
      await delay(Math.min(intervalMs, remainingMs), undefined, { signal });
      throwIfCancelled(signal);
      if (intervalMs >= remainingMs || Date.now() >= expiresAt) break;

      let response: SendHttpResponse;
      try {
        response = await sendHttpRequest({
          url: discovery.token_endpoint,
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: tokenParams.toString(),
          signal,
          timeoutMs: Math.min(30_000, Math.max(1, expiresAt - Date.now())),
        });
      } catch (error) {
        const code = oauthErrorCode(error);
        if (code === 'authorization_pending') continue;
        if (code === 'slow_down') {
          intervalMs += 5000;
          continue;
        }
        if (code === 'expired_token') break;
        if (code === 'access_denied') {
          throw new HttpError('DEVICE_LOGIN_DENIED', 'Grok authorization was declined.');
        }
        if (error instanceof HttpError && (error.code === 'TIMEOUT' || error.code === 'NETWORK_ERROR')) {
          intervalMs *= 2;
          continue;
        }
        throw error;
      }

      const record: AuthRecord = {
        version: 1,
        client_id: config.oauthClientId,
        token_endpoint: discovery.token_endpoint,
        ...parseTokenGrant(response.data, invalidDeviceResponse),
      };

      throwIfCancelled(signal);
      fs.mkdirSync(config.authDir, { recursive: true, mode: 0o700 });
      const release = await acquireAuthLock(config.authFile, signal);
      try {
        throwIfCancelled(signal);
        if (JSON.stringify(readAuthData(config.authFile)) !== previousAuth) {
          throw new HttpError('DEVICE_LOGIN_SUPERSEDED', 'The local credential changed while this sign-in was pending. Check its status before starting a new sign-in.');
        }
        saveAuthDataAtomic(config.authFile, record);
      } finally {
        await release();
      }
      return;
    }
    throw new HttpError('DEVICE_LOGIN_EXPIRED', 'The Grok device code expired.');
  }

  return { prompt, waitForAuthorization, authFile: config.authFile };
}

export async function loginWithDeviceCode(): Promise<void> {
  const { prompt, waitForAuthorization, authFile } = await startDeviceFlow();
  const expiresAt = new Date(prompt.expires_at);
  const expiresIn = Math.ceil((expiresAt.getTime() - Date.now()) / 1000);
  console.error('\n========================================================');
  console.error('  xAI Subscription OAuth Device Login');
  console.error('========================================================');
  console.error(`1. Visit the authorization page: ${prompt.verification_uri_complete ?? prompt.verification_uri}`);
  console.error(`2. Confirm code: ${prompt.user_code}`);
  console.error(`3. Code expires at: ${expiresAt.toLocaleTimeString()} (in ${expiresIn}s)`);
  console.error('\nWaiting for browser authorization (Ctrl+C to cancel)...');
  await waitForAuthorization();
  console.error('\n✓ Successfully authenticated with xAI Subscription OAuth.');
  console.error(`Tokens saved to: ${authFile}\n`);
}

async function performTokenRefreshUnderLock(authData: AuthRecord, authFilePath: string): Promise<string> {
  const refreshToken = authData?.tokens?.refresh_token;
  if (!isOAuthToken(refreshToken)) {
    throw oauthRequired('No Grok OAuth refresh token is available.');
  }

  const tokenEndpoint = authData.token_endpoint || 'https://auth.x.ai/oauth2/token';
  validateOAuthUrl(tokenEndpoint);

  const refreshParams = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: authData.client_id,
    refresh_token: refreshToken,
  });

  // A refresh can rotate the refresh token upstream. Once sent, finish and save it
  // even if the caller disconnects; the owning MCP server drains this task on close.
  const res = await sendHttpRequest({
    url: tokenEndpoint,
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: refreshParams.toString(),
    timeoutMs: 30_000,
  }).catch((error: unknown) => {
    if (error instanceof HttpError && oauthErrorCode(error) === 'invalid_grant') {
      throw oauthRequired('xAI rejected the Grok OAuth refresh grant.', error.status);
    }
    throw error;
  });

  const grant = parseTokenGrant(res.data, () =>
    new HttpError('OAUTH_INVALID_TOKEN_RESPONSE', 'xAI returned an invalid OAuth token response.', res.status));
  const updatedRecord: AuthRecord = {
    ...authData,
    ...grant,
    tokens: {
      access_token: grant.tokens.access_token,
      refresh_token: grant.tokens.refresh_token ?? refreshToken,
    },
  };

  saveAuthDataAtomic(authFilePath, updatedRecord);
  return updatedRecord.tokens.access_token;
}

/**
 * Get valid OAuth access token, refreshing preemptively if expiring within 120s.
 * Concurrency-safe: shares auth.json across multiple agent processes using proper-lockfile.
 */
export async function getValidOAuthAccessToken(signal?: AbortSignal): Promise<string> {
  throwIfCancelled(signal);
  const config = loadConfig();
  const authFilePath = config.authFile;

  let authData = readAuthData(authFilePath);
  if (!authData || !isOAuthToken(authData.tokens?.access_token)) {
    throw oauthRequired('No Grok OAuth credential is available.');
  }

  const now = Date.now();
  const timeRemaining = (authData.expires_at || 0) - now;

  if (timeRemaining > 120_000) {
    return authData.tokens.access_token;
  }

  ensureAuthFileExists(authFilePath);
  const release = await acquireAuthLock(authFilePath, signal);
  try {
    throwIfCancelled(signal);
    authData = readAuthData(authFilePath);
    const updatedRemaining = (authData?.expires_at || 0) - Date.now();
    if (updatedRemaining > 120_000 && isOAuthToken(authData?.tokens?.access_token)) {
      return authData.tokens.access_token;
    }

    if (!authData) {
      throw oauthRequired('The Grok OAuth credential was removed.');
    }

    const token = await performTokenRefreshUnderLock(authData, authFilePath);
    throwIfCancelled(signal);
    return token;
  } finally {
    await release();
  }
}

/**
 * Force refresh token on HTTP 401 error.
 * If another concurrent process has already rotated the token, the new token is reused.
 */
export async function forceRefreshToken(rejectedAccessToken: string, signal?: AbortSignal): Promise<string> {
  throwIfCancelled(signal);
  const config = loadConfig();
  const authFilePath = config.authFile;

  ensureAuthFileExists(authFilePath);
  const release = await acquireAuthLock(authFilePath, signal);
  try {
    throwIfCancelled(signal);
    const authData = readAuthData(authFilePath);
    if (!authData || !authData.tokens) {
      throw oauthRequired('The Grok OAuth credential is missing or corrupted.');
    }

    if (isOAuthToken(authData.tokens.access_token) && authData.tokens.access_token !== rejectedAccessToken) {
      return authData.tokens.access_token;
    }

    const token = await performTokenRefreshUnderLock(authData, authFilePath);
    throwIfCancelled(signal);
    return token;
  } finally {
    await release();
  }
}

/**
 * Retrieve auth status without probing quota or revealing secret tokens.
 */
export function getAuthStatus(): AuthStatus {
  const config = loadConfig();
  const authData = readAuthData(config.authFile);

  const hasApiKey = Boolean(config.apiKey);
  const hasOAuth = isOAuthToken(authData?.tokens?.access_token);

  const expiry = new Date(authData?.expires_at ?? NaN);
  const oauthExpiresAt = hasOAuth && Number.isFinite(expiry.getTime()) ? expiry.toISOString() : null;

  return {
    hasApiKey,
    apiKeyConfiguredFrom: process.env.XAI_API_KEY ? 'environment_variable' : process.env.XAI_API_KEY_FILE ? 'key_file' : null,
    hasOAuth,
    oauthExpiresAt,
    defaultAuthMode: config.authMode,
    authFile: config.authFile,
  };
}

/**
 * Logout by safely removing the local OAuth auth.json file under lock.
 * Does NOT revoke cloud authorization and does NOT modify API keys.
 */
export async function logout(): Promise<void> {
  const config = loadConfig();
  const authFilePath = config.authFile;

  if (!fs.existsSync(authFilePath)) {
    console.error('No OAuth auth file found. Already logged out.');
    return;
  }

  const release = await lockfile.lock(authFilePath, LOCK_OPTIONS);
  try {
    if (fs.existsSync(authFilePath)) {
      fs.unlinkSync(authFilePath);
    }
    console.error(`✓ Removed local OAuth token file: ${authFilePath}`);
  } finally {
    await release();
  }
}
