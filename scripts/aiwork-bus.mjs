#!/usr/bin/env node
// Lightweight CLI fallback so any agent can talk to the AIWork bus even without MCP enabled.

const args = process.argv.slice(2);
const cmd = args[0];
const baseUrl = new URL(process.env.AIWORK_BASE_URL ?? process.env.AIWORK_MCP_URL ?? 'http://127.0.0.1:4388').origin;

function getFlag(name) {
  const idx = args.indexOf(`--${name}`);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

async function postJson(url, body) {
  const token = process.env.AIWORK_BUS_TOKEN;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    redirect: 'error',
    body: JSON.stringify(body)
  });
  const text = await res.text();
  if (!res.ok) {
    console.error(`HTTP ${res.status}: ${text}`);
    process.exit(1);
  }
  console.log(text);
}

if (cmd === 'send') {
  const taskId = getFlag('task') ?? process.env.AIWORK_TASK_ID;
  const fromAgent = getFlag('from') ?? process.env.AIWORK_AGENT_ID ?? 'deepseek';
  const toAgent = getFlag('to') ?? 'human';
  const content = getFlag('msg');
  const artifactId = getFlag('artifact');
  if (!taskId || !content) {
    console.error('Usage: node aiwork-bus.mjs send --task <id> --from <agent> --to <target> --msg "<text>"');
    process.exit(1);
  }
  await postJson(`${baseUrl}/api/tasks/${taskId}/messages`, {
    fromAgent,
    toAgent,
    content,
    artifactId,
    kind: 'handoff',
    triggerAgent: true
  });
} else if (cmd === 'artifact') {
  const taskId = getFlag('task') ?? process.env.AIWORK_TASK_ID;
  const author = getFlag('author') ?? process.env.AIWORK_AGENT_ID ?? 'deepseek';
  const title = getFlag('title') ?? 'Untitled Artifact';
  const kind = getFlag('kind') ?? 'note';
  const content = getFlag('content');
  if (!taskId || !content) {
    console.error('Usage: node aiwork-bus.mjs artifact --task <id> --author <agent> --kind spec --title "<t>" --content "<c>"');
    process.exit(1);
  }
  await postJson(`${baseUrl}/api/bus/artifact`, { taskId, author, title, kind, content });
} else if (cmd === 'status') {
  const taskId = getFlag('task') ?? process.env.AIWORK_TASK_ID;
  const agentId = getFlag('agent') ?? process.env.AIWORK_AGENT_ID ?? 'deepseek';
  const status = getFlag('status') ?? 'ready_for_merge';
  const note = getFlag('note');
  if (!taskId) {
    console.error('Usage: node aiwork-bus.mjs status --task <id> --agent <agent> --status ready_for_merge --note "<n>"');
    process.exit(1);
  }
  await postJson(`${baseUrl}/api/bus/status`, { taskId, agentId, status, note });
} else {
  console.error('Commands: send | artifact | status');
  process.exit(1);
}
