import { createInterface } from 'node:readline';

const token = process.env.AIWORK_BUS_TOKEN;
const endpoint = new URL(process.env.AIWORK_MCP_URL ?? process.argv[2]);
if (!token || endpoint.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)) {
  throw new Error('AIWork 本地 MCP 总线配置无效。');
}

const input = createInterface({ input: process.stdin });
let version;
for await (const line of input) {
  if (!line.trim()) continue;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    process.stdout.write('{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Invalid JSON"}}\n');
    continue;
  }
  try {
    const response = await fetch(endpoint, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: {
        Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
        ...(version ? { 'MCP-Protocol-Version': version } : {})
      },
      body: JSON.stringify(message)
    });
    if (!response.ok) throw new Error(`AIWork MCP HTTP ${response.status}`);
    if (response.status !== 202 && response.status !== 204) {
      const reply = await response.json();
      if (message.method === 'initialize' && typeof reply.result?.protocolVersion === 'string') version = reply.result.protocolVersion;
      process.stdout.write(`${JSON.stringify(reply)}\n`);
    }
  } catch (err) {
    if (message?.id !== undefined) {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: err.message } })}\n`);
    }
  }
}
