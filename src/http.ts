import { request, EnvHttpProxyAgent, type Dispatcher } from 'undici';
import { version } from './version.js';

const proxyAgent = new EnvHttpProxyAgent();
const maxAuthResponseBytes = 64 * 1024;

export class HttpError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number | null = null,
    readonly data?: unknown,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export function abortError(signal: AbortSignal): HttpError {
  return signal.reason instanceof HttpError
    ? signal.reason
    : new HttpError('CANCELLED', 'The request was cancelled.');
}

function parseRetryAfter(value: string | string[] | undefined): number | undefined {
  if (typeof value !== 'string') return undefined;
  const header = value.trim();
  if (/^\d+$/.test(header)) {
    const ms = Number(header) * 1000;
    return Number.isSafeInteger(ms) ? ms : undefined;
  }
  const date = /^[A-Za-z]{3}, /.test(header) ? Date.parse(header) : NaN;
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

function httpStatusError(status: number, data: unknown, retryAfterMs?: number): HttpError {
  switch (status) {
    case 401: return new HttpError('UPSTREAM_AUTH_ERROR', 'The upstream service rejected authentication.', status, data);
    case 403: return new HttpError('UPSTREAM_FORBIDDEN', 'The upstream service denied access.', status, data);
    case 429: return new HttpError('UPSTREAM_RATE_LIMITED', 'The upstream service rate-limited this request.', status, data, retryAfterMs);
    default:
      return new HttpError(status >= 500 ? 'UPSTREAM_SERVER_ERROR' : 'UPSTREAM_HTTP_ERROR',
        `The upstream service returned HTTP ${status}.`, status, data);
  }
}

export interface SendHttpOptions {
  url: string;
  method?: Dispatcher.HttpMethod;
  headers?: Record<string, string>;
  body?: string | Buffer | null;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export interface SendHttpResponse {
  status: number;
  data: unknown;
}

async function readBody(response: Dispatcher.ResponseData, limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    const contentLength = response.headers['content-length'];
    if (Number(contentLength) > limit) {
      throw new HttpError('UPSTREAM_RESPONSE_TOO_LARGE', 'The upstream response exceeded the byte limit.', response.statusCode);
    }
    for await (const chunk of response.body) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > limit) {
        throw new HttpError('UPSTREAM_RESPONSE_TOO_LARGE', 'The upstream response exceeded the byte limit.', response.statusCode);
      }
      chunks.push(buffer);
    }
    return Buffer.concat(chunks, bytes).toString('utf8');
  } finally {
    response.body.destroy();
  }
}

/** Send a single HTTP request, consuming at most the configured number of bytes. */
export async function sendHttpRequest({
  url, method = 'GET', headers = {}, body = null, signal, timeoutMs, maxResponseBytes = maxAuthResponseBytes,
}: SendHttpOptions): Promise<SendHttpResponse> {
  const timeout = timeoutMs === undefined ? undefined : new AbortController();
  const timer = timeout && setTimeout(
    () => timeout.abort(new HttpError('TIMEOUT', 'The upstream HTTP exchange timed out.')), timeoutMs,
  );
  const requestSignal = signal && timeout ? AbortSignal.any([signal, timeout.signal]) : signal ?? timeout?.signal;
  try {
    if (requestSignal?.aborted) throw abortError(requestSignal);
    const response = await request(url, {
      method, headers: { 'User-Agent': `x-search-mcp/${version}`, ...headers }, body,
      dispatcher: proxyAgent, signal: requestSignal,
    });
    const text = await readBody(response, maxResponseBytes);
    const contentType = response.headers['content-type'];
    let data: unknown = text;
    if (String(contentType ?? '').includes('application/json') || text.trimStart().startsWith('{')) {
      try { data = JSON.parse(text); } catch { /* Keep the bounded body for opt-in diagnostics. */ }
    }
    const status = response.statusCode;
    if (status < 200 || status >= 300) {
      throw httpStatusError(status, data, parseRetryAfter(response.headers['retry-after']));
    }
    return { status, data };
  } catch (error) {
    if (requestSignal?.aborted) throw abortError(requestSignal);
    if (error instanceof HttpError) throw error;
    throw new HttpError('NETWORK_ERROR', 'The upstream connection ended before a complete response was received.');
  } finally {
    clearTimeout(timer);
  }
}
