import { McpServer, ProtocolError } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { executeSearch } from './search.js';
import { HttpError } from './http.js';
import { InvalidWatchRequest, WatchStore } from './watch-store.js';
export { WatchStore, watchDatabasePath } from './watch-store.js';

export const eventsExtension = 'io.modelcontextprotocol/events';
const eventName = 'x_search.evidence_found';
const watchArguments = z.strictObject({ watch_id: z.uuid() });
const pollRequest = z.strictObject({
  name: z.string().min(1).max(128),
  arguments: watchArguments,
  cursor: z.string().max(256).nullish(),
  maxAgeMs: z.int().nonnegative().optional(),
  maxEvents: z.int().positive().optional(),
});
const payload = z.strictObject({
  watch_id: z.uuid(),
  post_id: z.string().regex(/^\d{1,20}$/),
  url: z.url(),
});

export function registerEvents(instance: McpServer, store: WatchStore) {
  const core = instance.server;
  core.registerCapabilities({ extensions: { [eventsExtension]: {} } });
  core.setRequestHandler('events/list', { params: z.strictObject({ cursor: z.string().optional() }) }, params => {
    if (params.cursor !== undefined) throw new ProtocolError(-32602, 'Invalid event list cursor.');
    return {
      events: [{
        name: eventName,
        description: 'A configured watch found new X post evidence.',
        delivery: ['poll'],
        inputSchema: z.toJSONSchema(watchArguments),
        payloadSchema: z.toJSONSchema(payload),
      }],
    };
  });
  core.setRequestHandler('events/poll', { params: pollRequest }, params => {
    if (params.name !== eventName) throw new ProtocolError(-32023, 'Event not found.', { kind: 'event' });
    const id = params.arguments.watch_id;
    try {
      const { rows, ...state } = store.poll(id, params.cursor ?? null, Math.min(params.maxEvents ?? 20, 50), params.maxAgeMs);
      return {
        ...state,
        nextPollMs: 30_000,
        events: rows.map(row => ({
          eventId: row.post_id,
          name: eventName,
          timestamp: new Date(row.observed_at).toISOString(),
          data: { watch_id: id, post_id: row.post_id, url: row.url },
        })),
      };
    } catch (error) {
      if (error instanceof InvalidWatchRequest) throw new ProtocolError(-32602, error.message);
      throw error;
    }
  });
}

/** The Events binding adds Mcp-Name to the SDK's core routing-header checks. */
export async function validateEventHeaders(request: Request): Promise<Response | undefined> {
  if (request.method !== 'POST' || request.headers.get('Mcp-Method') !== 'events/poll') return;
  const body = await request.clone().json().catch(() => undefined);
  const name = body?.method === 'events/poll' ? body.params?.name : undefined;
  if (typeof name !== 'string') return;
  const header = request.headers.get('Mcp-Name');
  const encoded = '=?base64?' + Buffer.from(name).toString('base64') + '?=';
  if (header === name || header === encoded) return;
  const id = typeof body.id === 'string' || typeof body.id === 'number' ? body.id : null;
  return Response.json({ jsonrpc: '2.0', id,
    error: { code: -32020, message: 'Mcp-Name must match the event name.' },
  }, { status: 400 });
}

export async function runDueWatch(
  store: WatchStore,
  options: { signal?: AbortSignal; now?: number; search?: typeof executeSearch; trackCleanup?: (task: Promise<unknown>) => void } = {},
) {
  if (options.signal?.aborted) return;
  const watch = store.claim(options.now);
  if (!watch) return;
  let result;
  try {
    result = await (options.search ?? executeSearch)({ query: watch.query }, {
      signal: options.signal, trackCleanup: options.trackCleanup,
    });
  } catch (error) {
    const status = options.signal?.aborted ? 'interrupted' : error instanceof HttpError ? error.code : 'SEARCH_ERROR';
    store.finish(watch, status, [], options.now);
    return;
  }
  if (options.signal?.aborted) store.finish(watch, 'interrupted', [], options.now);
  else store.finish(watch, result.status, result.search_execution === 'observed'
    ? result.sources.filter(source => source.kind === 'x_post') : [], options.now);
}

export function startWatchScheduler(store: WatchStore) {
  const controller = new AbortController();
  const cleanup = new Set<Promise<unknown>>();
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void>;
  function schedule() {
    if (controller.signal.aborted) return;
    running = runDueWatch(store, {
      signal: controller.signal,
      trackCleanup(task) {
        cleanup.add(task);
        void task.then(() => cleanup.delete(task), () => cleanup.delete(task));
      },
    }).catch(() => { console.error('x-search-mcp watch database operation failed.'); }).finally(() => {
      if (!controller.signal.aborted) {
        timer = setTimeout(schedule, 5000);
        timer.unref();
      }
    });
  }
  schedule();
  return async () => {
    controller.abort();
    clearTimeout(timer);
    await running;
    await Promise.allSettled(cleanup);
  };
}
