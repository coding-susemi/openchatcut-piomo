import type { IncomingMessage, ServerResponse } from 'node:http';

export function sessionIdOf(req: IncomingMessage): string | null {
  const value = req.headers['mcp-session-id'];
  return typeof value === 'string' && value ? value : null;
}

export function sendSessionError(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    jsonrpc: '2.0',
    error: { code: status === 404 ? -32001 : -32000, message },
    id: null,
  }));
}

export async function readMcpPostBody(req: IncomingMessage, limitBytes: number): Promise<unknown> {
  const contentType = typeof req.headers['content-type'] === 'string'
    ? req.headers['content-type'].split(';', 1)[0]!.trim().toLowerCase()
    : '';
  if (contentType !== 'application/json') throw new Error('MCP POST requires application/json');
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > limitBytes) throw new Error('MCP request body exceeds 2 MiB');
    chunks.push(buffer);
  }
  if (bytes === 0) throw new Error('MCP request body is empty');
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw new Error('MCP request body is invalid JSON');
  }
}
