import { randomUUID } from 'node:crypto';
import {
  CLIENT_CAPABILITIES_META_KEY, acceptedContent, inputRequired, type ClientCapabilities, type ServerContext,
} from '@modelcontextprotocol/server';
import { z } from 'zod';
import { startDeviceFlow } from './auth.js';
import { abortError, HttpError } from './http.js';
import type { AuthorizationPending } from './tool-contract.js';

const confirmation = z.strictObject({ authorize: z.boolean() });
const confirmInput = 'grok_consent';
type Request = ServerContext['mcpReq'];
type State = { queryKey: string } & (
  { phase: 'confirm'; id: string; expiresAt: number } |
  { phase: 'starting'; controller: AbortController } |
  { phase: 'pending'; controller: AbortController; result: AuthorizationPending; polling?: Promise<void> } |
  { phase: 'failed'; error: unknown; expiresAt: number }
);

/** One consent and device grant at a time, scoped to the original search. */
export function createDeviceAuthorization() {
  let state: State | undefined;

  function expire() {
    if ((state?.phase === 'confirm' || state?.phase === 'failed') && state.expiresAt <= Date.now()) {
      state = undefined;
    }
  }

  return {
    verify(id: string) {
      expire();
      if (state?.phase !== 'confirm' || state.id !== id) throw new Error('Unknown Grok sign-in continuation.');
      return id;
    },

    begin(queryKey: string, request: Request) {
      const envelope = request.envelope as Record<string, ClientCapabilities | undefined> | undefined;
      if (!envelope?.[CLIENT_CAPABILITIES_META_KEY]?.elicitation?.form) return undefined;

      expire();
      if (state?.phase === 'failed') {
        const failure = state;
        state = undefined;
        if (failure.queryKey === queryKey) throw failure.error;
      }
      if (state?.phase === 'pending' && state.queryKey === queryKey) return state.result;
      if (state) {
        throw new HttpError('AUTHORIZATION_IN_PROGRESS', 'Finish the current Grok sign-in before starting another.');
      }

      const id = randomUUID();
      state = { id, queryKey, expiresAt: Date.now() + 120_000, phase: 'confirm' };
      return inputRequired({
        requestState: id,
        inputRequests: {
          [confirmInput]: inputRequired.elicit({
            mode: 'form',
            message: 'Sign in to your Grok subscription to run this X search?',
            requestedSchema: {
              type: 'object',
              properties: { authorize: { type: 'boolean', title: 'Authorize Grok' } },
              required: ['authorize'],
            },
          }),
        },
      });
    },

    async resume(queryKey: string, request: Request): Promise<AuthorizationPending> {
      expire();
      if (state?.phase !== 'confirm' || request.requestState<string>() !== state.id || queryKey !== state.queryKey) {
        throw new HttpError('INVALID_AUTHORIZATION_STATE', 'This Grok sign-in request expired or does not match this search.');
      }
      state = undefined;
      if (acceptedContent(request.inputResponses, confirmInput, confirmation)?.authorize !== true) {
        throw new HttpError('AUTHORIZATION_DECLINED', 'Grok sign-in was declined.');
      }
      if (request.signal.aborted) throw abortError(request.signal);

      const controller = new AbortController();
      const starting = { queryKey, controller, phase: 'starting' as const };
      state = starting;
      const cancel = () => controller.abort(request.signal.reason);
      request.signal.addEventListener('abort', cancel, { once: true });
      try {
        const { prompt, waitForAuthorization } = await startDeviceFlow(controller.signal);
        if (controller.signal.aborted) throw abortError(controller.signal);
        const result: AuthorizationPending = {
          status: 'authorization_pending',
          action: {
            type: 'verify_device',
            url: prompt.verification_uri_complete ?? prompt.verification_uri,
            user_code: prompt.user_code,
            expires_at: prompt.expires_at,
          },
        };
        const pending: State = { queryKey, result, controller, phase: 'pending' };
        state = pending;
        pending.polling = waitForAuthorization().then(
          () => { if (state === pending) state = undefined; },
          error => {
            if (state === pending) state = { queryKey, error, expiresAt: Date.now() + 120_000, phase: 'failed' };
          },
        );
        return result;
      } finally {
        request.signal.removeEventListener('abort', cancel);
        if (state === starting) state = undefined;
      }
    },

    async close() {
      const current = state;
      state = undefined;
      if (current?.phase === 'pending' || current?.phase === 'starting') current.controller.abort();
      if (current?.phase === 'pending') await current.polling;
    },
  };
}
