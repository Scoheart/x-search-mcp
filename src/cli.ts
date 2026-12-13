import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startPersonalHttp, startStdio } from './server.js';
import { loadHttpOptions } from './http-config.js';
import { manageHttpListener } from './http-cli.js';
import { loginWithDeviceCode, getAuthStatus, logout } from './auth.js';
import { executeSearch } from './search.js';
import { listCallLogs } from './call-log.js';
import { loadAppsMode, loadConfig } from './config.js';
import { searchFailure } from './tool-contract.js';
import { authModeSchema } from './search-input.js';

export async function runCli(argv = process.argv.slice(2)): Promise<void> {
  const [command, subCommand, ...rest] = argv;

  if (command === '--help' || command === '-h' || command === 'help'
    || ((command === 'http' || command === '--http') && argv.slice(1).some(value => value === '--help' || value === '-h'))) {
    console.log(`Usage: x-search-mcp [--stdio] | http [options] | auth <login|status|logout> | watch <add|list|remove> | config | search "<query>" | logs

MCP 2026-07-28 over stdio or Streamable HTTP.
Set X_SEARCH_APPS=on to enable source cards and post previews.

HTTP options:
  --host <address>          Bind address (default: 127.0.0.1)
  --port <number>           TCP port (default: 8000; 0 chooses an available port)
  --path <path>             MCP endpoint (default: /mcp)
  --token-file <file>       Private file containing the single-account HTTP bearer token
  --allowed-host <hostname> Allow an additional single-account Host hostname; repeatable, no ports
  --allowed-origin <url>    Allow an exact browser origin; repeatable
  --gateway                Serve x_search over HTTP for 2025-11-25 and 2026-07-28 clients
  --interactive-login       Enable Grok elicitation for a personal loopback listener
  --events                 Serve durable MCP Events polling and run configured watches on loopback

HTTP credentials: X_SEARCH_HTTP_TOKEN or X_SEARCH_HTTP_TOKEN_FILE.
Optional --gateway device login: X_SEARCH_DEVICE_TOKEN_FILE (separate private secret, OAuth mode only).
Other HTTP environment defaults: X_SEARCH_HTTP_HOST, X_SEARCH_HTTP_PORT,
X_SEARCH_HTTP_PATH, X_SEARCH_HTTP_ALLOWED_HOSTS, X_SEARCH_HTTP_ALLOWED_ORIGINS.`);
    return;
  }

  if (command === 'http' || command === '--http') {
    const args = argv.slice(1);
    const managementFile = process.env.X_SEARCH_DEVICE_TOKEN_FILE;
    const service = await startPersonalHttp({
      deviceToken: managementFile ? readFileSync(managementFile, 'utf8').trim() : undefined,
      ...loadHttpOptions(args.filter(argument => !['--gateway', '--interactive-login', '--events'].includes(argument))),
      gateway: args.includes('--gateway'),
      interactiveLogin: args.includes('--interactive-login'),
      eventsDatabase: args.includes('--events') ? (await import('./watch-store.js')).watchDatabasePath() : undefined,
    });
    manageHttpListener(service, 'x-search-mcp');
    return;
  }

  // Default: run stdio MCP server
  if (!command || command === '--stdio') {
    await startStdio();
    return;
  }

  if (command === 'watch') {
    (await import('./watch-cli.js')).runWatchCommand(argv.slice(1));
    return;
  }

  // auth command group
  if (command === 'auth') {
    if (subCommand === 'login') {
      await loginWithDeviceCode();
      return;
    }

    if (subCommand === 'status') {
      const status = getAuthStatus();
      console.log(JSON.stringify(status, null, 2));
      return;
    }

    if (subCommand === 'logout') {
      await logout();
      return;
    }

    console.error('Unknown auth command. Available commands:');
    console.error('  x-search-mcp auth login');
    console.error('  x-search-mcp auth status');
    console.error('  x-search-mcp auth logout');
    process.exit(1);
  }

  // config command: generates safe mcpServers configuration JSON
  if (command === 'config') {
    const config = loadConfig();
    const currentScriptPath = path.resolve(process.argv[1]);

    const envConfig: Record<string, string> = {
      X_SEARCH_AUTH_MODE: config.authMode,
      X_SEARCH_MODEL: config.model,
    };

    if (process.env.X_SEARCH_APPS !== undefined) {
      envConfig.X_SEARCH_APPS = loadAppsMode();
    }
    if (process.env.X_SEARCH_AUTH_FILE) {
      envConfig.X_SEARCH_AUTH_FILE = config.authFile;
    }
    if (process.env.XAI_OAUTH_CLIENT_ID) {
      envConfig.XAI_OAUTH_CLIENT_ID = config.oauthClientId;
    }
    if (process.env.XAI_API_KEY_FILE) {
      envConfig.XAI_API_KEY_FILE = process.env.XAI_API_KEY_FILE;
    }
    if (process.env.X_SEARCH_ENV_FILE) {
      envConfig.X_SEARCH_ENV_FILE = process.env.X_SEARCH_ENV_FILE;
    }

    const mcpConfig = {
      mcpServers: {
        'x-search': {
          command: process.execPath,
          args: [currentScriptPath],
          env: envConfig,
          timeout: 600,
        },
      },
    };

    console.log(JSON.stringify(mcpConfig, null, 2));
    return;
  }

  // search command: direct CLI query testing
  if (command === 'search') {
    const query = subCommand;
    if (!query) {
      console.error('Usage: x-search-mcp search "<query>" [--auth auto|api_key|oauth]');
      process.exit(1);
    }

    let authMode: string | undefined;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--auth' && rest[i + 1]) {
        authMode = rest[i + 1];
        i++;
      }
    }

    try {
      const result = await executeSearch({ query }, { authMode: authModeSchema.optional().parse(authMode) });
      console.log(JSON.stringify(result, null, 2));
    } catch (error) {
      console.error(JSON.stringify(searchFailure(error), null, 2));
      process.exitCode = 1;
    }
    return;
  }

  if (command === 'logs') {
    const listed = await listCallLogs();
    console.log(JSON.stringify(listed, null, 2));
    return;
  }

  console.error(`Unknown command: ${command}`);
  console.error('Available commands:');
  console.error('  x-search-mcp [--stdio]           Start MCP server over stdio');
  console.error('  x-search-mcp http [options]      Start authenticated Streamable HTTP');
  console.error('  x-search-mcp auth login          Login with xAI OAuth Device Flow');
  console.error('  x-search-mcp auth status         Show credentials status (safe)');
  console.error('  x-search-mcp auth logout         Delete local OAuth token file');
  console.error('  x-search-mcp config              Print mcpServers JSON configuration');
  console.error('  x-search-mcp search "<query>"    Direct search query');
  console.error('  x-search-mcp logs                 List recent local call logs');
  process.exit(1);
}
