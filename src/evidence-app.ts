import { readFile } from 'node:fs/promises';
import { ResourceTemplate, type McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { sendHttpRequest } from './http.js';

export const evidenceUri = 'ui://x-search/evidence.html';
const mimeType = 'text/html;profile=mcp-app';
const ui = { csp: { connectDomains: [], resourceDomains: [], frameDomains: [] } };
const file = new URL('../evidence.html', import.meta.url);
let document: Promise<string> | undefined;
const embedSchema = z.object({ type: z.literal('rich'), url: z.url(), html: z.string(), author_name: z.unknown().optional() });

export function registerEvidenceApp(server: McpServer) {
  server.registerResource('x-search-evidence', evidenceUri, {
    title: 'X Search sources',
    mimeType,
    _meta: { ui },
  }, async uri => {
    document ??= readFile(file, 'utf8');
    return { contents: [{ uri: uri.href, mimeType, text: await document, _meta: { ui } }] };
  });

  const postPreview = new ResourceTemplate('x-post://preview/{postId}', { list: undefined });
  server.registerResource('x-post-preview', postPreview, {
    title: 'Preview X post',
    mimeType: 'application/json',
  }, async (uri, { postId }, context) => {
    if (typeof postId !== 'string' || !/^[1-9]\d{0,19}$/.test(postId) || uri.href !== `x-post://preview/${postId}`) {
      throw new Error('Invalid X post ID.');
    }
    const endpoint = new URL('https://publish.x.com/oembed');
    endpoint.search = new URLSearchParams({
      url: `https://x.com/i/status/${postId}`,
      omit_script: 'true',
      hide_thread: 'true',
      dnt: 'true',
    }).toString();
    try {
      const { data } = await sendHttpRequest({
        url: endpoint.href, signal: context.mcpReq.signal, timeoutMs: 4_000, maxResponseBytes: 24_576,
      });
      const embed = embedSchema.parse(data);
      const permalink = new URL(embed.url);
      if (permalink.protocol === 'https:' && !permalink.port && !permalink.username && !permalink.password
        && ['x.com', 'twitter.com'].includes(permalink.hostname) && permalink.pathname.endsWith(`/status/${postId}`)) {
        return {
          contents: [{
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify({ html: embed.html, author: typeof embed.author_name === 'string' ? embed.author_name.slice(0, 120) : '' }),
          }],
        };
      }
    } catch {
      // Deleted, protected, and temporarily unavailable posts keep their original link.
    }
    throw new Error('Post preview unavailable.');
  });
}
