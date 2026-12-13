import { setTimeout as delay } from 'node:timers/promises';
import { abortError, HttpError, sendHttpRequest } from './http.js';
import { loadConfig } from './config.js';
import { writeCallLog } from './call-log.js';
import { getValidOAuthAccessToken, forceRefreshToken, oauthRequired } from './auth.js';
import { validateSearchParams } from './search-input.js';
import { normalizeSearchResponse } from './search-response.js';
import type { XSearchResult } from './tool-contract.js';
import type { AuthMode, CallLogAttempt, CallLogEntry } from './types.js';

export { validateCalendarDate, validateAndNormalizeHandles, validateSearchParams } from './search-input.js';

const endpoint = 'https://api.x.ai/v1/responses';

export interface ExecuteSearchOptions {
  signal?: AbortSignal;
  authMode?: AuthMode;
  retryRateLimit?: boolean;
  resolveApiKey?: () => Promise<string>;
  trackCleanup?: (task: Promise<unknown>) => void;
}

function logError(error: unknown): NonNullable<CallLogEntry['error']> {
  return error instanceof HttpError
    ? { code: error.code, message: error.message, status: error.status }
    : { code: 'SEARCH_ERROR', message: 'The search could not be completed.', status: null };
}

function untilAborted<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(abortError(signal));
    signal.addEventListener('abort', abort, { once: true });
    task.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
  });
}

/** One time budget covers key lookup, any credential refresh, rate limiting and response reads. */
export async function executeSearch(rawParams: unknown, options: ExecuteSearchOptions = {}): Promise<XSearchResult> {
  const started = performance.now();
  const params = validateSearchParams(rawParams);
  const managed = Boolean(options.resolveApiKey);
  const config = loadConfig({ managed });
  const startedAt = new Date().toISOString();
  const deadline = started + config.deadlineMs;
  const budget = new AbortController();
  const deadlineError = new HttpError('SEARCH_DEADLINE_EXCEEDED', 'The search exceeded its total time budget.');
  const timer = setTimeout(() => budget.abort(deadlineError), Math.max(0, deadline - performance.now()));
  const signal = options.signal ? AbortSignal.any([options.signal, budget.signal]) : budget.signal;

  function checkBudget() {
    if (!signal.aborted && performance.now() >= deadline) budget.abort(deadlineError);
    if (signal.aborted) throw abortError(signal);
  }

  const { query, detail, ...filters } = params;
  const body = {
    model: config.model,
    input: [{ role: 'user', content: query }],
    tools: [{ type: 'x_search', ...filters }],
    store: false,
    max_turns: config.maxTurns,
    ...(config.reasoningEffort ? { reasoning: { effort: config.reasoningEffort } } : {}),
  };
  const serialized = JSON.stringify(body);
  const attempts: CallLogAttempt[] = [];
  const mode = options.authMode ?? config.authMode;
  const usesOAuth = !managed && (mode === 'oauth' || (mode === 'auto' && !config.apiKey));
  const credentialSource = usesOAuth ? 'oauth' : 'api_key';
  let failure: CallLogEntry['error'] = null;
  let xSearchCalls: number | null = null;

  function waitForCredential(task: Promise<string>): Promise<string> {
    // A submitted refresh can rotate the token. Let it persist under the lock
    // while freeing the search caller on timeout or disconnection.
    options.trackCleanup?.(task);
    return untilAborted(task, signal);
  }

  async function post(credential: string) {
    checkBudget();
    try {
      const response = await sendHttpRequest({
        url: endpoint, method: 'POST', body: serialized, signal, maxResponseBytes: config.maxResponseBytes,
        headers: { Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json' },
      });
      attempts.push({ http_status: response.status, raw_response: config.logMode === 'debug' ? response.data : null, error: null });
      return response;
    } catch (error) {
      const info = logError(error);
      attempts.push({
        http_status: info.status,
        raw_response: config.logMode === 'debug' && error instanceof HttpError ? error.data ?? null : null,
        error: info,
      });
      throw error;
    }
  }

  try {
    checkBudget();
    const credential = options.resolveApiKey ? await waitForCredential(options.resolveApiKey())
      : usesOAuth ? await waitForCredential(getValidOAuthAccessToken(signal))
      : config.apiKey;
    if (!credential) {
      throw managed ? new HttpError('XAI_KEY_REQUIRED', 'Bind an xAI API key in Settings.', 409)
        : new HttpError('API_KEY_REQUIRED', 'Configure XAI_API_KEY or XAI_API_KEY_FILE.');
    }

    let response;
    try {
      response = await post(credential);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      if (usesOAuth && error.status === 401) {
        const fresh = await waitForCredential(forceRefreshToken(credential, signal));
        try { response = await post(fresh); } catch (retryError) {
          if (retryError instanceof HttpError && retryError.status === 401) {
            throw oauthRequired('xAI rejected the Grok OAuth credential after refresh.', 401);
          }
          throw retryError;
        }
      } else if (!managed && options.retryRateLimit !== false && error.status === 429 && error.retryAfterMs !== undefined
        && error.retryAfterMs < deadline - performance.now()) {
        if (error.retryAfterMs > 0) await delay(error.retryAfterMs, undefined, { signal });
        response = await post(credential);
      } else {
        throw error;
      }
    }

    const data = response.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new HttpError('INVALID_UPSTREAM_RESPONSE', 'xAI did not return a search response object.', response.status);
    }
    const upstream = data as Record<string, unknown>;
    if (upstream.status === 'failed' || upstream.error) {
      throw new HttpError('UPSTREAM_SERVER_ERROR', 'xAI reported a failed search.', response.status);
    }

    const normalized = normalizeSearchResponse(upstream, detail ?? 'concise');
    if (!normalized.answer && !normalized.sources.length) {
      throw new HttpError('EMPTY_SEARCH_RESPONSE', 'xAI returned no answer or sources.', response.status);
    }
    checkBudget();
    xSearchCalls = normalized.usage.x_search_calls;
    return {
      ...normalized,
      model: config.model,
      usage: { ...normalized.usage, requests: attempts.length },
      elapsed_ms: Math.round(performance.now() - started),
    };
  } catch (error) {
    const cause = signal.aborted ? abortError(signal) : error;
    failure = logError(cause);
    throw cause;
  } finally {
    clearTimeout(timer);
    if (config.logMode !== 'off') {
      const log = writeCallLog({
        started_at: startedAt,
        elapsed_ms: Math.round(performance.now() - started),
        endpoint, model: config.model, query, credential_source: credentialSource,
        billing_mode: usesOAuth ? 'subscription_oauth' : 'api_metered',
        request: body, attempts, outcome: failure ? 'error' : 'success', error: failure, x_search_calls: xSearchCalls,
      }).catch(() => null);
      options.trackCleanup?.(log);
    }
  }
}
