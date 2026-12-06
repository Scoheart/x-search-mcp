#!/usr/bin/env node
import { runHostedCli } from '../src/cli.js';

runHostedCli().catch(error => {
  console.error('Could not start x-search-mcp-hosted:', error.message);
  process.exitCode = 1;
});
