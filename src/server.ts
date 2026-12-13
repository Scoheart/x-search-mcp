import { McpServer, type ServerContext } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createGatewayDeviceManager } from './gateway-device.js';
import { loadAppsMode, loadConfig } from './config.js';
import { createDeviceAuthorization } from './device-login.js';
import { evidenceUri, registerEvidenceApp } from './evidence-app.js';
import { HttpError } from './http.js';
import { startHttp, type HttpServerOptions, type RunningHttpServer } from './http-server.js';
import { executeSearch } from './search.js';
import { searchInputSchema } from './search-input.js';
import { searchFailure, searchOutputSchema, searchToolResult } from './tool-contract.js';
import type { XSearchInput } from './types.js';
import { version } from './version.js';

type TrackCleanup = (task: Promise<unknown>) => void;
type SearchHandler = (params: XSearchInput, context: ServerContext, trackCleanup: TrackCleanup) => ReturnType<typeof executeSearch>;
const personalSearch: SearchHandler = (params, context, trackCleanup) =>
  executeSearch(params, { signal: context.mcpReq.signal, trackCleanup });

export function createServer(): McpServer {
  return createSearchServer(personalSearch);
}

export function createStdioServer(): McpServer {
  return createSearchServer(personalSearch, { deviceAuthorization: createDeviceAuthorization(), ownsAuthorization: true });
}

export async function startPersonalHttp(options: HttpServerOptions & {
  deviceToken?: string;
  interactiveLogin?: boolean;
  eventsDatabase?: string;
}): Promise<RunningHttpServer> {
  if (options.deviceToken !== undefined && (!options.gateway || loadConfig().authMode !== 'oauth' ||
      !/^[A-Za-z0-9_-]{32,256}$/.test(options.deviceToken) || options.deviceToken === options.token)) {
    throw new Error('Device management requires --gateway, OAuth mode and a separate management secret.');
  }
  if (options.gateway) {
    if (options.authentication) throw new Error('Use the hosted server for MCP OAuth.');
    if (options.interactiveLogin || options.eventsDatabase) {
      throw new Error('Gateway mode cannot expose interactive login or Events.');
    }
    // Stateless MCP requests share one account, so honor backoff across clients,
    // without caching queries, responses or credentials.
    let resumeAt = 0;
    const search: SearchHandler = async (params, context, trackCleanup) => {
      const remaining = Math.ceil(resumeAt - performance.now());
      if (remaining > 0) {
        throw new HttpError('UPSTREAM_RATE_LIMITED', 'The upstream service is cooling down.', 429, undefined, remaining);
      }
      try {
        return await executeSearch(params, { signal: context.mcpReq.signal, trackCleanup, retryRateLimit: false });
      } catch (error) {
        if (error instanceof HttpError && error.code === 'UPSTREAM_RATE_LIMITED') {
          const wait = error.retryAfterMs ?? 30_000;
          resumeAt = Math.max(resumeAt, performance.now() + wait);
          throw new HttpError(error.code, error.message, 429, undefined, wait);
        }
        throw error;
      }
    };
    const deviceManager = options.deviceToken
      ? createGatewayDeviceManager(options.deviceToken, () => { resumeAt = 0; }) : undefined;
    return startHttp(() => createSearchServer(search, { gateway: true }), { ...options, deviceManager });
  }
  if (!options.interactiveLogin && !options.eventsDatabase) return startHttp(createServer, options);
  if (!['127.0.0.1', '::1'].includes(options.host ?? '127.0.0.1')
    || options.allowedHosts?.length || options.allowedOrigins?.length || options.authentication) {
    throw new Error('Interactive login and Events require a personal loopback listener with no extra hosts or origins.');
  }

  // Modern HTTP constructs a fresh MCP server for each round. The listener
  // owns the continuation, and every round presents the same service credential.
  const deviceAuthorization = options.interactiveLogin ? createDeviceAuthorization() : undefined;
  const eventModule = options.eventsDatabase ? await import('./events.js') : undefined;
  const store = eventModule && new eventModule.WatchStore(options.eventsDatabase!);
  let service: RunningHttpServer;
  try {
    service = await startHttp(() => {
      const server = createSearchServer(personalSearch, { deviceAuthorization });
      if (store) eventModule.registerEvents(server, store);
      return server;
    }, {
      ...options,
      guardRequest: eventModule?.validateEventHeaders ?? options.guardRequest,
    });
  } catch (error) {
    store?.close();
    throw error;
  }
  const stopWatching = store && eventModule.startWatchScheduler(store);
  let closing: Promise<void> | undefined;
  return {
    url: service.url,
    close() {
      closing ??= Promise.allSettled([deviceAuthorization?.close(), stopWatching?.(), service.close()]).then(results => {
        store?.close();
        const rejected = results.find(result => result.status === 'rejected');
        if (rejected?.status === 'rejected') throw rejected.reason;
      });
      return closing;
    },
  };
}

export function createManagedSearchServer(search: SearchHandler, settingsUrl: string, gateway = false): McpServer {
  return createSearchServer(search, { settingsUrl, gateway });
}

function createSearchServer(search: SearchHandler, options: {
  settingsUrl?: string;
  deviceAuthorization?: ReturnType<typeof createDeviceAuthorization>;
  ownsAuthorization?: boolean;
  gateway?: boolean;
} = {}): McpServer {
  const { deviceAuthorization, settingsUrl } = options;
  const appsEnabled = !options.gateway && loadAppsMode() === 'on';
  const instance = new McpServer({ name: 'x-search-mcp', version }, {
    supportedProtocolVersions: options.gateway ? ['2026-07-28', '2025-11-25'] : ['2026-07-28'],
    inputRequired: { legacyShim: false },
    requestState: {
      verify(state) {
        if (!deviceAuthorization) throw new Error('This server has no Grok sign-in continuation.');
        return deviceAuthorization.verify(state);
      },
    },
  });
  if (appsEnabled) registerEvidenceApp(instance);
  const active = new Set<Promise<unknown>>();
  let closing: Promise<void> | undefined;

  function trackCleanup(task: Promise<unknown>) {
    active.add(task);
    void task.then(() => { active.delete(task); }, () => { active.delete(task); });
  }

  async function runSearch(params: XSearchInput, context: ServerContext) {
    const request = context.mcpReq;
    const resuming = request.requestState() !== undefined || request.inputResponses !== undefined;
    const queryKey = JSON.stringify(params);
    try {
      if (resuming) {
        if (!deviceAuthorization) throw new HttpError('INVALID_AUTHORIZATION_STATE', 'This search does not have a pending sign-in.');
        return searchToolResult(await deviceAuthorization.resume(queryKey, request));
      }
      return searchToolResult(await search(params, context, trackCleanup));
    } catch (error) {
      if (!resuming && error instanceof HttpError && error.code === 'AUTH_REQUIRED') {
        try {
          const next = deviceAuthorization?.begin(queryKey, request);
          if (next) return 'resultType' in next ? next : searchToolResult(next);
        } catch (authorizationError) {
          return searchToolResult(searchFailure(authorizationError));
        }
      }
      return searchToolResult(searchFailure(error, settingsUrl));
    }
  }

  instance.registerTool('x_search', {
    title: 'Search X',
    description: 'Search public X posts by query, account and date. Returns a bounded answer, canonical sources and usage counts.'
      + (deviceAuthorization ? ' Can ask the user to sign in to Grok when needed.' : ''),
    inputSchema: searchInputSchema,
    outputSchema: searchOutputSchema,
    _meta: appsEnabled ? { ui: { resourceUri: evidenceUri } } : undefined,
    annotations: options.gateway ? undefined : { readOnlyHint: !deviceAuthorization, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, (params, context) => {
    if (closing) throw new Error('MCP server is closing.');
    const task = runSearch(params, context);
    trackCleanup(task);
    return task;
  });

  const closeTransport = instance.server.close.bind(instance.server);
  instance.server.close = () => {
    closing ??= Promise.resolve().then(async () => {
      const authorization = options.ownsAuthorization ? deviceAuthorization?.close() : undefined;
      try {
        await closeTransport();
      } finally {
        while (active.size) await Promise.allSettled(active);
        await authorization;
      }
    });
    return closing;
  };
  return instance;
}

export function startStdio() {
  return serveStdio(createStdioServer, { legacy: 'reject' });
}
