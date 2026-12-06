import type { RunningHttpServer } from './http-server.js';

export function manageHttpListener(service: RunningHttpServer, command: string) {
  const stop = () => {
    void service.close().catch(() => {
      console.error('Could not shut down the HTTP MCP service cleanly');
      process.exitCode = 1;
    }).finally(() => {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    });
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  console.error(`${command} HTTP listening at ${service.url}`);
}
