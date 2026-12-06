import { z } from 'zod';
import { HttpError } from './http.js';

const citation = {
  url: z.string(),
  cited_in_answer: z.literal(true).optional(),
};
const sourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('x_post'), ...citation, post_id: z.string(), handle: z.string().optional() }),
  z.strictObject({ kind: z.literal('web'), ...citation }),
]);

const count = z.number().int().nonnegative();
export const searchSuccessSchema = z.strictObject({
  status: z.enum(['complete', 'partial', 'unverified']),
  search_execution: z.enum(['observed', 'unknown']),
  model: z.string(),
  answer: z.string(),
  sources: z.array(sourceSchema),
  truncated: z.boolean(),
  usage: z.strictObject({
    requests: count,
    x_search_calls: count.nullable(),
    x_posts_fetched: count.nullable(),
    x_users_fetched: count.nullable(),
    input_tokens: count.nullable(),
    output_tokens: count.nullable(),
  }),
  elapsed_ms: count,
});

const recoverySchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('cli_login'), command: z.literal('x-search-mcp auth login') }),
  z.strictObject({ type: z.literal('bind_key'), url: z.string() }),
]);
const searchFailureSchema = z.strictObject({
  status: z.literal('error'),
  error: z.strictObject({
    code: z.string(),
    message: z.string(),
    http_status: z.number().int().optional(),
    retry_after_ms: count.optional(),
  }),
  action: recoverySchema.optional(),
});
const authorizationPendingSchema = z.strictObject({
  status: z.literal('authorization_pending'),
  action: z.strictObject({
    type: z.literal('verify_device'),
    url: z.string(),
    user_code: z.string(),
    expires_at: z.string(),
  }),
});
export const searchOutputSchema = z.discriminatedUnion('status', [
  searchSuccessSchema, searchFailureSchema, authorizationPendingSchema,
]);

export type SearchSource = z.infer<typeof sourceSchema>;
export type XSearchResult = z.infer<typeof searchSuccessSchema>;
export type AuthorizationPending = z.infer<typeof authorizationPendingSchema>;
type SearchFailure = z.infer<typeof searchFailureSchema>;

export function searchFailure(cause: unknown, settingsUrl?: string): SearchFailure {
  if (!(cause instanceof HttpError)) {
    return { status: 'error', error: { code: 'SEARCH_ERROR', message: 'The search could not be completed.' } };
  }
  const message = cause.code === 'UPSTREAM_FORBIDDEN'
    ? 'xAI denied access. Check API balance or X Search subscription entitlement.' : cause.message;
  const result: SearchFailure = {
    status: 'error',
    error: {
      code: cause.code,
      message,
      ...(cause.status === null ? {} : { http_status: cause.status }),
      ...(cause.retryAfterMs === undefined ? {} : { retry_after_ms: cause.retryAfterMs }),
    },
  };
  if (cause.code === 'AUTH_REQUIRED') {
    result.action = { type: 'cli_login', command: 'x-search-mcp auth login' };
  } else if (settingsUrl && ['XAI_KEY_REQUIRED', 'UPSTREAM_AUTH_ERROR'].includes(cause.code)) {
    result.action = { type: 'bind_key', url: settingsUrl };
  }
  return result;
}

export function searchToolResult(result: XSearchResult | SearchFailure | AuthorizationPending) {
  // A concise transcript entry keeps the structured answer and sources together
  // without serializing the entire result a second time in the MCP content.
  const text = result.status === 'error' ? result.error.message
    : result.status === 'authorization_pending'
      ? `Open ${result.action.url} and verify code ${result.action.user_code}. Retry this search after approving in Grok.`
      : result.search_execution === 'unknown' ? 'Search execution was not confirmed by xAI.'
        : result.sources.length ? `X search returned ${result.sources.length} sources.` : 'X search returned no verifiable sources.';
  return {
    content: [{ type: 'text' as const, text }],
    structuredContent: result,
    ...(result.status === 'error' ? { isError: true } : {}),
  };
}
