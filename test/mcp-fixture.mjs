export const protocol = '2026-07-28';
export const modern = { versionNegotiation: { mode: { pin: protocol } } };

export function rpc(id, method, params = {}) {
  return { jsonrpc: '2.0', id, method, params: {
    ...params,
    _meta: {
      'io.modelcontextprotocol/protocolVersion': protocol,
      'io.modelcontextprotocol/clientCapabilities': {},
    },
  } };
}

export function httpHeaders(call) {
  return {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': protocol,
    'mcp-method': call.method,
    ...(call.params?.name ? { 'mcp-name': call.params.name } : {}),
  };
}
