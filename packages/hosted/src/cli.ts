import { parseHttpOptions } from '../../../src/http-config.js';
import { manageHttpListener } from '../../../src/http-cli.js';
import type { RunningHttpServer } from '../../../src/http-server.js';
import { BindingStore } from './bindings.js';
import { httpsUrl } from './identity.js';
import { loadLocalKeyProvider, readPrivateFile } from './keys.js';
import { startMultiUserHttp, type MultiUserOptions } from './service.js';

const prefix = 'X_SEARCH_MULTI_USER_';

function readClientSecret(file: string): string {
  try {
    const buffer = readPrivateFile(file, 4096);
    try {
      const secret = buffer.toString('utf8').trim();
      if (!secret || /\s/.test(secret) || buffer.length > 4096) throw new Error('Invalid secret');
      return secret;
    } finally { buffer.fill(0); }
  } catch {
    throw new Error(`${prefix}OIDC_CLIENT_SECRET_FILE must be a non-empty private file owned by the service user`);
  }
}

export function loadMultiUserOptions(args: string[], env: NodeJS.ProcessEnv = process.env) {
  const dev = args.includes('--dev-local-key');
  const { host, port, path, allowedHosts, allowedOrigins, tokenFile } = parseHttpOptions(
    args.filter(argument => argument !== '--dev-local-key' && argument !== '--gateway'), env,
  );
  if (tokenFile) throw new Error('--token-file applies only to single-account HTTP');
  if (allowedHosts.length) throw new Error('Managed HTTP derives the allowed public host from X_SEARCH_MULTI_USER_PUBLIC_URL');
  if (host !== '127.0.0.1' && host !== '::1') throw new Error('Managed HTTP must bind to loopback');
  const required = (name: string): string => {
    const value = env[prefix + name]?.trim();
    if (!value) throw new Error(`Set ${prefix}${name}`);
    return value;
  };
  const publicUrl = httpsUrl(required('PUBLIC_URL'), 'X_SEARCH_MULTI_USER_PUBLIC_URL');
  if (path !== undefined && path !== publicUrl.pathname) {
    throw new Error('Managed HTTP path must match X_SEARCH_MULTI_USER_PUBLIC_URL');
  }
  const options: MultiUserOptions = {
    publicUrl: publicUrl.href,
    host, port, allowedOrigins, gateway: args.includes('--gateway'),
    issuer: required('ISSUER'),
    jwksUri: required('JWKS_URL'),
    scope: env[prefix + 'SCOPE']?.trim() || 'openid',
    allowedSubjects: required('ALLOWED_SUBJECTS').split(',').map(subject => subject.trim()),
    settings: {
      clientId: required('OIDC_CLIENT_ID'),
      clientSecret: readClientSecret(required('OIDC_CLIENT_SECRET_FILE')),
    },
  };
  const database = required('DATABASE');
  const keys = dev
    ? { type: 'local', file: required('DEV_KEY_FILE') } as const
    : { type: 'kms', options: {
      region: required('KMS_REGION'),
      keyId: required('KMS_KEY_ID'),
      roleName: required('KMS_ROLE_NAME'),
      endpoint: env[prefix + 'KMS_ENDPOINT']?.trim() || undefined,
      caFile: env[prefix + 'KMS_CA_FILE']?.trim() || undefined,
    } } as const;
  return { options, database, keys };
}

export async function startMultiUserCli(args: string[]): Promise<RunningHttpServer> {
  const { options, database, keys } = loadMultiUserOptions(args);
  const provider = keys.type === 'local' ? loadLocalKeyProvider(keys.file)
    : (await import('./kms.js')).createAliyunKeyProvider(keys.options);
  const store = new BindingStore(database, provider);
  try {
    const service = await startMultiUserHttp(options, store);
    let closing: Promise<void> | undefined;
    return { url: service.url, close: () => closing ??= service.close().finally(() => store.close()) };
  } catch (error) {
    store.close();
    throw error;
  }
}

export async function runHostedCli(args = process.argv.slice(2)) {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`Usage: x-search-mcp-hosted [options]

Serve X Search over HTTP with per-user MCP OAuth and encrypted xAI API key bindings.

  --host <address>       Bind to 127.0.0.1 or ::1 (default: 127.0.0.1)
  --port <number>        Listen port (default: 8000)
  --path <path>          Match the path in X_SEARCH_MULTI_USER_PUBLIC_URL
  --allowed-origin <url> Allow an additional exact browser origin
  --gateway              Accept MCP 2025-11-25 and 2026-07-28 with the same OAuth checks
  --dev-local-key        Use a private local wrapping key for development

Set X_SEARCH_MULTI_USER_* credentials and listener settings as described in the hosted package's dist/multi-user.md.`);
    return;
  }
  manageHttpListener(await startMultiUserCli(args), 'x-search-mcp-hosted');
}
