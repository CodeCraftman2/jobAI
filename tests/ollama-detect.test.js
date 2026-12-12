const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const ollama = require('../src/core/ollama-detect');
const FirstRunManager = require('../src/core/first-run');
const syncServer = require('../src/services/sync.server');

const tags = (status, models) => async (url) => ({ ok: status === 200, status, url, json: async () => ({ models }) });

test('ollama: picks the preferred model, else the largest chat model, never an embedding model', () => {
  assert.equal(ollama.pickModel([{ name: 'qwen3.5:2b-q4_K_M', size: 2 }, { name: 'qwen3.5:4b', size: 3 }]), 'qwen3.5:4b');
  assert.equal(ollama.pickModel([{ name: 'nomic-embed-text', size: 99 }, { name: 'llama3.2:1b', size: 1 }, { name: 'mistral:7b', size: 4 }]), 'mistral:7b');
  assert.equal(ollama.pickModel([{ name: 'nomic-embed-text', size: 99 }]), null);
  assert.equal(ollama.pickModel([]), null);
});

test('ollama: OLLAMA_HOST forms are turned into a URL to connect to', () => {
  assert.equal(ollama.hostUrl(''), 'http://127.0.0.1:11434');
  assert.equal(ollama.hostUrl('0.0.0.0'), 'http://127.0.0.1:11434');
  assert.equal(ollama.hostUrl('0.0.0.0:11500'), 'http://127.0.0.1:11500');
  assert.equal(ollama.hostUrl('http://localhost:11434/'), 'http://localhost:11434');
  assert.equal(ollama.hostUrl('::bad::'), 'http://127.0.0.1:11434');
});

test('ollama: detection reports what runs, and failures as not found', async () => {
  let r = await ollama.detectOllama({ host: 'http://127.0.0.1:11434', fetchImpl: tags(200, [{ name: 'qwen3.5:4b', size: 3 }]) });
  assert.deepEqual(r, { found: true, host: 'http://127.0.0.1:11434', model: 'qwen3.5:4b', models: ['qwen3.5:4b'] });
  r = await ollama.detectOllama({ fetchImpl: tags(200, []) });
  assert.equal(r.found, true);
  assert.equal(r.model, null, 'running, but no model pulled yet');
  r = await ollama.detectOllama({ fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
  assert.equal(r.found, false);
  r = await ollama.detectOllama({ fetchImpl: tags(500, []) });
  assert.equal(r.found, false);
});

test('ollama: a real refused port is reported quickly as not found', async () => {
  const srv = net.createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  await new Promise((r) => srv.close(r));
  const started = Date.now();
  const r = await ollama.detectOllama({ host: `http://127.0.0.1:${port}`, timeoutMs: 1500 });
  assert.equal(r.found, false);
  assert.ok(Date.now() - started < 3000);
});

test('ollama: its settings make Ollama the answering AI, and setup treats it as enough', () => {
  const env = ollama.ollamaEnv({ host: 'http://127.0.0.1:11434', model: 'mistral:7b' });
  assert.equal(env.LLM_PROVIDER, 'gateway');
  assert.equal(env.GATEWAY_BASE_URL, 'http://127.0.0.1:11434/v1');
  assert.equal(env.GATEWAY_MODELS, 'mistral:7b');
  assert.equal(env.GATEWAY_EFFORT, 'none');
  assert.equal(ollama.ollamaEnv({ host: 'http://127.0.0.1:11434', model: null }).GATEWAY_MODELS, 'qwen3.5:4b');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobai-ollama-'));
  const envPath = path.join(dir, '.env');
  fs.writeFileSync(envPath, ['GEMINI_API_KEY=', ...Object.entries(env).map(([k, v]) => `${k}=${v}`)].join('\n'));
  const frm = new FirstRunManager({ envPath, sentinelPath: path.join(dir, 'done'), logger: {} });
  assert.equal(frm.llmReady(), true, 'no Gemini key needed with a local Ollama');
  assert.deepEqual(frm.getStatus().localAi, { provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'mistral:7b' });

  // A remote custom provider, or Ollama configured but not chosen, is not reported as local AI.
  fs.writeFileSync(envPath, 'LLM_PROVIDER=gateway\nGATEWAY_BASE_URL=https://openrouter.ai/api/v1\nGATEWAY_API_KEY=sk-or-x\n');
  assert.equal(frm.getStatus().localAi, null);
  fs.writeFileSync(envPath, 'LLM_PROVIDER=gemini\nGATEWAY_BASE_URL=http://localhost:11434/v1\nGATEWAY_API_KEY=ollama\n');
  assert.equal(frm.getStatus().localAi, null);
  assert.equal(frm.llmReady(), false, 'Gemini chosen but no Gemini key');
});

test('sync: a taken port is reported with its code so the app can warn', async () => {
  const first = await syncServer.start({ port: 0 });
  const { port } = first.address();
  const second = await syncServer.start({ port });
  assert.equal(second, null);
  assert.equal(syncServer.lastError().code, 'EADDRINUSE');
  assert.equal(syncServer.lastError().port, port);
  first.close();
  const again = await syncServer.start({ port: 0 });
  assert.equal(syncServer.lastError(), null, 'cleared on a successful start');
  again.close();
});
