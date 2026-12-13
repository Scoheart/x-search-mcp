import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { getAuthStatus, logout, startDeviceFlow } from './auth.js';
import { HttpError } from './http.js';

// One personal listener owns one login. No device polling secret or stored credential crosses this boundary.
type Challenge = { verificationUrl: string; userCode: string; expiresAt: string };
type Phase = 'idle' | 'starting' | 'pending' | 'expired' | 'denied' | 'failed';

export function createGatewayDeviceManager(token: string, onAuthorized: () => void) {
  const expected = Buffer.from(`Bearer ${token}`);
  let phase: Phase = 'idle';
  let challenge: Challenge | undefined;
  let flow: { controller: AbortController; done: Promise<void> } | undefined;
  let updating = false;
  let closed = false;

  async function authorize(signal: AbortSignal) {
    try {
      const { prompt, waitForAuthorization } = await startDeviceFlow(signal);
      signal.throwIfAborted();
      challenge = { verificationUrl: prompt.verification_uri_complete ?? prompt.verification_uri,
        userCode: prompt.user_code, expiresAt: prompt.expires_at };
      phase = 'pending';
      await waitForAuthorization();
      phase = 'idle';
      onAuthorized();
    } catch (error) {
      const code = error instanceof HttpError ? error.code : '';
      phase = signal.aborted ? 'idle' : code === 'DEVICE_LOGIN_DENIED' ? 'denied'
        : code === 'DEVICE_LOGIN_EXPIRED' ? 'expired' : 'failed';
    } finally {
      challenge = undefined;
      flow = undefined;
    }
  }

  async function cancel() {
    const running = flow;
    running?.controller.abort();
    await running?.done;
    phase = 'idle';
  }

  return {
    async close() { closed = true; await cancel(); },
    async handle(req: IncomingMessage, res: ServerResponse) {
      const reply = (code: number, body: object) => {
        res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(body));
      };
      const supplied = Buffer.from(req.headers.authorization ?? '');
      if (req.headers.origin !== undefined || req.headersDistinct.authorization?.length !== 1 ||
          supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        return reply(401, { error: 'Management authorization required' });
      }
      if (closed || updating) return reply(409, { error: 'Device management is busy' });
      switch (req.method) {
        case 'GET': break;
        case 'POST': {
          if (!flow) {
            phase = 'starting';
            const controller = new AbortController();
            flow = { controller, done: authorize(controller.signal) };
          }
          break;
        }
        case 'PATCH': // Cancel the pending grant without deleting the existing account.
        case 'DELETE':
          updating = true;
          try {
            await cancel();
            if (req.method === 'DELETE') await logout();
          } finally { updating = false; }
          break;
        default: return reply(405, { error: 'Method not allowed' });
      }
      return reply(200, { phase, connected: getAuthStatus().hasOAuth, ...challenge });
    },
  };
}
