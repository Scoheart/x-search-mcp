import type { SearchSource, XSearchResult } from './tool-contract.js';
import type { SearchDetail } from './types.js';

const xSearchTools = new Set(['x_search', 'x_keyword_search', 'x_semantic_search', 'x_user_search', 'x_thread_fetch']);
const xHosts = new Set(['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com']);
const limits = {
  concise: { answerBytes: 3000, sources: 8 },
  detailed: { answerBytes: 16000, sources: 24 },
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function normalizeSource(value: unknown): SearchSource | undefined {
  const candidate = text(value);
  if (candidate.length > 1024 || !/^https?:\/\//i.test(candidate) || /[\x00-\x1f\x7f]/.test(candidate)) return;
  let url: URL;
  try { url = new URL(candidate); } catch { return; }
  if (url.username || url.password) return;
  if (!url.port && xHosts.has(url.hostname)) {
    const match = /^\/([A-Za-z0-9_]{1,15})\/status\/(\d{1,20})(?:\/(?:photo|video)\/\d+)?\/?$/.exec(url.pathname);
    const id = match?.[2] ?? /^\/i\/web\/status\/(\d{1,20})\/?$/.exec(url.pathname)?.[1];
    if (id) {
      const handle = match?.[1].toLowerCase() === 'i' ? undefined : match?.[1];
      return { kind: 'x_post', url: `https://x.com/${handle ?? 'i'}/status/${id}`, post_id: id, ...(handle ? { handle } : {}) };
    }
  }
  url.hash = '';
  if (url.href.length <= 1024) return { kind: 'web', url: url.href };
}

function boundedAnswer(answer: string, limit: number): string {
  const bytes = Buffer.from(answer);
  if (bytes.length <= limit) return answer;
  let end = limit;
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8').trimEnd();
}

/** Project upstream data into bounded answer, checked source links and usage counts. */
export function normalizeSearchResponse(raw: Record<string, unknown>, detail: SearchDetail) {
  const canonicalAnswer = text(raw.output_text);
  const parts: string[] = [];
  const sources = new Map<string, SearchSource>();
  const calls = new Set<string>();
  let callsWithoutId = 0;

  function addSource(value: unknown, cited = false): void {
    const source = normalizeSource(value);
    if (!source) return;
    const key = source.kind === 'x_post' ? `post:${source.post_id}` : source.url;
    const existing = sources.get(key);
    const preferred = existing?.kind === 'x_post' && existing.handle ? existing : source;
    sources.set(key, { ...preferred, ...(existing?.cited_in_answer || cited ? { cited_in_answer: true as const } : {}) });
  }

  for (const list of [raw.citations, raw.sources]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) addSource(record(entry)?.url ?? entry);
  }

  for (const entry of Array.isArray(raw.output) ? raw.output : []) {
    const item = record(entry);
    if (!item) continue;
    const name = text(item.name) || text(item.tool_name);
    const id = text(item.call_id) || text(item.id);
    if (xSearchTools.has(name) || id.startsWith('xs_')) {
      if (id) calls.add(id);
      else callsWithoutId++;
    }
    if (item.type !== 'message' || item.role !== 'assistant' || !Array.isArray(item.content)) continue;
    for (const entry of item.content) {
      const block = record(entry);
      if (block?.type !== 'output_text' || typeof block.text !== 'string') continue;
      if (block.text.trim()) parts.push(block.text.trim());
      if (!Array.isArray(block.annotations)) continue;
      for (const value of block.annotations) {
        const annotation = record(value);
        if (annotation?.type !== 'url_citation') continue;
        const start = count(annotation.start_index);
        const end = count(annotation.end_index);
        addSource(annotation.url ?? record(annotation.citation)?.url,
          start !== null && end !== null && start < end && end <= block.text.length);
      }
    }
  }

  const fullAnswer = canonicalAnswer || parts.join('\n\n');
  const limit = limits[detail];
  const answer = boundedAnswer(fullAnswer, limit.answerBytes);
  const ranked = [...sources.values()].sort((a, b) =>
    Number(b.kind === 'x_post') - Number(a.kind === 'x_post')
    || Number(Boolean(b.cited_in_answer)) - Number(Boolean(a.cited_in_answer)));
  const usage = record(raw.usage);
  const tools = record(usage?.server_side_tool_usage_details);
  const xSearchCalls = calls.size + callsWithoutId;
  const postsFetched = count(tools?.x_posts_fetched);
  const usersFetched = count(tools?.x_users_fetched);
  const searchExecution: XSearchResult['search_execution'] = xSearchCalls > 0 || (postsFetched ?? 0) > 0 || (usersFetched ?? 0) > 0
    ? 'observed' : 'unknown';
  const status: XSearchResult['status'] = raw.status === 'incomplete' ? 'partial'
    : searchExecution === 'observed' && ranked.some(source => source.kind === 'x_post') ? 'complete' : 'unverified';

  return {
    status,
    search_execution: searchExecution,
    answer,
    sources: ranked.slice(0, limit.sources),
    truncated: answer !== fullAnswer || ranked.length > limit.sources,
    usage: {
      x_search_calls: xSearchCalls || null,
      x_posts_fetched: postsFetched,
      x_users_fetched: usersFetched,
      input_tokens: count(usage?.input_tokens),
      output_tokens: count(usage?.output_tokens),
    },
  };
}
