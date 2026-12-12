const test = require('node:test');
const assert = require('node:assert/strict');
const { startMockGateway } = require('./helpers/mock-gateway');
const { llm, configure, collectNotices, textRequest } = require('./helpers/service');
const lf = require('../src/services/local-fallback');
const answerMemory = require('../src/services/answer-memory.service');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const GOOD_DSA = '**Pattern:** Two Pointers\n\n```cpp\nint main() { return 0; }\n```\n\nTime: O(n) | Space: O(1)';

// ── settings and the "looks wrong" check ────────────────────────────────
test('local fallback: defaults, and Ollama set up as the custom provider carries over', () => {
  let s = lf.settings({});
  assert.equal(s.enabled, true);
  assert.equal(s.baseUrl, 'http://127.0.0.1:11434/v1');
  assert.equal(s.model, 'qwen3.5:4b');
  assert.deepEqual(s.waitMs, { dsa: 5000, interview: 2000 });
  assert.equal(lf.waitFor(s, 'interview'), 2000);
  assert.equal(lf.waitFor(s, 'dsa'), 5000);

  s = lf.settings({ GATEWAY_BASE_URL: 'http://localhost:11434/v1', GATEWAY_MODELS: 'qwen3.5:2b-q4_K_M,x' });
  assert.equal(s.baseUrl, 'http://localhost:11434/v1');
  assert.equal(s.model, 'qwen3.5:2b-q4_K_M');

  s = lf.settings({ LOCAL_FALLBACK: 'false', LOCAL_WAIT_DSA_MS: '7000', LOCAL_WAIT_INTERVIEW_MS: 'x', LOCAL_MODEL: 'm' });
  assert.equal(s.enabled, false);
  assert.deepEqual(s.waitMs, { dsa: 7000, interview: 2000 });
  assert.equal(s.model, 'm');
  assert.ok(lf.sameEndpoint('http://localhost:11434/v1/', 'http://127.0.0.1:11434/v1'));
  assert.equal(lf.apiRoot('http://127.0.0.1:11434/v1'), 'http://127.0.0.1:11434');
});

test('local fallback: what counts as a broken coding answer', () => {
  assert.equal(lf.answerProblem('', 'dsa'), 'empty answer');
  assert.equal(lf.answerProblem("I'm sorry, but I can't help with that.", 'dsa'), 'refused to answer');
  assert.equal(lf.answerProblem('Approach...\n```cpp\nint main() {', 'dsa'), 'cut off inside the code');
  assert.equal(lf.answerProblem('Approach: '.padEnd(400, 'x'), 'dsa'), 'no code in the answer');
  assert.equal(lf.answerProblem(GOOD_DSA, 'dsa'), '');
  assert.equal(lf.answerProblem('The screen is unreadable; please re-capture.', 'dsa'), '', 'a short reply needs no code');
  assert.equal(lf.answerProblem('Approach: '.padEnd(400, 'x'), 'interview'), '', 'interview answers need no code');
});

// ── the race ─────────────────────────────────────────────────────────────
/** A fake model: starts answering after `at` ms (or fails), and records whether it was cancelled. */
function fake(name, { at = 0, fail = false, chunks = [`${name} answer`] } = {}) {
  const state = { started: false, cancelled: false };
  const run = (onDelta, signal) => new Promise((resolve, reject) => {
    state.started = true;
    const timer = setTimeout(() => {
      if (fail) return reject(new Error(`${name} failed`));
      for (const c of chunks) if (onDelta) onDelta(c);
      resolve(chunks.join(''));
    }, at);
    if (signal) signal.addEventListener('abort', () => { state.cancelled = true; clearTimeout(timer); reject(lf.abortError()); });
  });
  return { run, state };
}

test('race: a main AI that answers in time is used, and the fallback is never asked', async () => {
  const main = fake('kimi', { at: 20 });
  const local = fake('ollama', { at: 10 });
  const r = await lf.raceAnswers({ primary: main.run, fallback: local.run, waitMs: 100 });
  assert.equal(r.who, 'primary');
  assert.equal(local.state.started, false);
});

test('race: past the wait, whichever starts answering first wins and the other is cancelled', async () => {
  let main = fake('kimi', { at: 300 });
  let local = fake('ollama', { at: 50 });
  const shown = [];
  let r = await lf.raceAnswers({ primary: main.run, fallback: local.run, waitMs: 50, onDelta: (d) => shown.push(d) });
  assert.equal(r.who, 'fallback');
  assert.equal(r.reason, 'slow');
  assert.equal(main.state.cancelled, true, 'the slow main request is cancelled');
  assert.deepEqual(shown, ['ollama answer'], 'only the winner reaches the screen');

  // The main AI is slow past the wait but still beats the (slower) local model: it wins.
  main = fake('kimi', { at: 120 });
  local = fake('ollama', { at: 500 });
  r = await lf.raceAnswers({ primary: main.run, fallback: local.run, waitMs: 50, onDelta: () => {} });
  assert.equal(r.who, 'primary');
  assert.equal(local.state.started, true);
  assert.equal(local.state.cancelled, true);
});

test('race: a failing main AI hands over at once; both failing is reported', async () => {
  const started = Date.now();
  let r = await lf.raceAnswers({ primary: fake('kimi', { fail: true }).run, fallback: fake('ollama').run, waitMs: 5000 });
  assert.equal(r.who, 'fallback');
  assert.equal(r.reason, 'error');
  assert.ok(Date.now() - started < 1000, 'no waiting for the timer after an error');

  await assert.rejects(
    lf.raceAnswers({ primary: fake('kimi', { fail: true }).run, fallback: fake('ollama', { fail: true }).run, waitMs: 10 }),
    (e) => e.errors && /kimi failed/.test(e.errors.primary.message) && /ollama failed/.test(e.errors.fallback.message),
  );
  // The local model failing first does not end the race: the main AI still answers.
  r = await lf.raceAnswers({ primary: fake('kimi', { at: 100 }).run, fallback: fake('ollama', { fail: true }).run, waitMs: 10 });
  assert.equal(r.who, 'primary');
});

// ── end to end through the LLM service, with two mock servers ───────────
async function twoServers(t, kimi, ollama) {
  const main = await startMockGateway({ models: ['kimi-k2'], ...kimi });
  const local = await startMockGateway({ models: ['qwen3.5:4b'], ...ollama });
  t.after(() => Promise.all([main.close(), local.close()]));
  return { main, local };
}

const dsaRequest = (text) => llm.tagRoute(textRequest(text), 'dsa');

test('coding mode: Kimi slower than the wait -> Ollama answers, Kimi is cancelled, the user is told', async (t) => {
  const { main, local } = await twoServers(t, { delay: { 'kimi-k2': 1500 }, text: { 'kimi-k2': GOOD_DSA } }, { text: { 'qwen3.5:4b': GOOD_DSA.replace('Two Pointers', 'Local') } });
  configure(main, { GATEWAY_MODELS: 'kimi-k2', LOCAL_FALLBACK: 'true', LOCAL_BASE_URL: local.url, LOCAL_MODEL: 'qwen3.5:4b', LOCAL_WAIT_DSA_MS: '200' });
  const notices = collectNotices();
  const shown = [];
  const request = dsaRequest('two sum');
  const started = Date.now();
  const text = await llm.executeStreamingRequest(request, (d) => shown.push(d));
  assert.match(text, /Local/);
  assert.ok(Date.now() - started < 1400, 'did not wait for Kimi');
  assert.equal(request._used.provider, 'local');
  await sleep(100);
  assert.equal(main.chatCalls()[0].aborted, true, 'the Kimi request was cancelled');
  assert.ok(notices.some((n) => /had not started answering after 0.2 s, so Ollama answered/.test(n.message)), JSON.stringify(notices));
});

test('coding mode: Kimi in time -> Kimi answers, Ollama is never asked, and the answer is remembered', async (t) => {
  const { main, local } = await twoServers(t, { text: { 'kimi-k2': GOOD_DSA } }, {});
  configure(main, { GATEWAY_MODELS: 'kimi-k2', LOCAL_FALLBACK: 'true', LOCAL_BASE_URL: local.url, LOCAL_WAIT_DSA_MS: '2000' });
  const saved = [];
  const original = answerMemory.remember;
  answerMemory.remember = (req, text, meta) => { saved.push(meta); return true; };
  t.after(() => { answerMemory.remember = original; });
  const text = await llm.executeStreamingRequest(dsaRequest('two sum'), () => {});
  assert.equal(text, GOOD_DSA);
  assert.equal(local.chatCalls().length, 0);
  assert.equal(saved.length, 1, "Kimi's answer is saved for later reuse");
  assert.equal(saved[0].model, 'kimi-k2');
});

test('coding mode: a broken Kimi answer is cleared and redone by Ollama', async (t) => {
  const broken = 'Approach: '.padEnd(500, 'blah ');
  const { main, local } = await twoServers(t, { text: { 'kimi-k2': broken } }, { text: { 'qwen3.5:4b': GOOD_DSA } });
  configure(main, { GATEWAY_MODELS: 'kimi-k2', LOCAL_FALLBACK: 'true', LOCAL_BASE_URL: local.url, LOCAL_WAIT_DSA_MS: '2000' });
  const notices = collectNotices();
  const events = [];
  const text = await llm.executeStreamingRequest(dsaRequest('two sum'), (d, info) => events.push(info && info.reset ? 'RESET' : d));
  assert.equal(text, GOOD_DSA);
  assert.deepEqual(events, [broken, 'RESET', GOOD_DSA], 'the broken text is cleared before the new answer streams');
  assert.ok(notices.some((n) => /looked wrong \(no code in the answer\)/.test(n.message)));
});

test('coding mode: when Ollama cannot do better, the Kimi answer is put back', async (t) => {
  const broken = 'Approach: '.padEnd(500, 'blah ');
  const { main, local } = await twoServers(t, { text: { 'kimi-k2': broken } }, { status: { 'qwen3.5:4b': 500 } });
  configure(main, { GATEWAY_MODELS: 'kimi-k2', LOCAL_FALLBACK: 'true', LOCAL_BASE_URL: local.url, LOCAL_WAIT_DSA_MS: '2000' });
  const events = [];
  const request = dsaRequest('two sum');
  const text = await llm.executeStreamingRequest(request, (d, info) => events.push(info && info.reset ? 'RESET' : d));
  assert.equal(text, broken.trim());
  assert.deepEqual(events, [broken, 'RESET', 'RESET', broken.trim()]);
  assert.equal(request._used.provider, 'gateway');
});

test('interview mode uses its own (shorter) wait', async (t) => {
  const { main, local } = await twoServers(t, { delay: { 'kimi-k2': 900 } }, {});
  configure(main, { GATEWAY_MODELS: 'kimi-k2', LOCAL_FALLBACK: 'true', LOCAL_BASE_URL: local.url, LOCAL_WAIT_DSA_MS: '5000', LOCAL_WAIT_INTERVIEW_MS: '100' });
  const text = await llm.executeStreamingRequest(textRequest('tell me about yourself'), () => {});
  assert.equal(text, 'answer from qwen3.5:4b');
});

test('no race when the main AI already is that Ollama, or the fallback is off', async (t) => {
  const { main, local } = await twoServers(t, { delay: { 'kimi-k2': 400 } }, {});
  configure(main, { GATEWAY_MODELS: 'kimi-k2', LOCAL_FALLBACK: 'true', LOCAL_BASE_URL: main.url, LOCAL_WAIT_DSA_MS: '50' });
  assert.equal(await llm.executeRequest(dsaRequest('q')), 'answer from kimi-k2');
  configure(main, { GATEWAY_MODELS: 'kimi-k2', LOCAL_FALLBACK: 'false', LOCAL_BASE_URL: local.url, LOCAL_WAIT_DSA_MS: '50' });
  assert.equal(await llm.executeRequest(dsaRequest('q')), 'answer from kimi-k2');
  assert.equal(local.chatCalls().length, 0);
});

test('provider names in messages', () => {
  process.env.GATEWAY_BASE_URL = 'https://api.moonshot.ai/v1';
  assert.equal(llm.providerLabel('gateway'), 'Kimi');
  assert.equal(llm.providerLabel('local'), 'Ollama');
  assert.equal(llm.providerLabel('gemini'), 'Gemini');
});

test('Test all AI: one row each for Gemini, the custom provider and Ollama', async (t) => {
  const { main, local } = await twoServers(t, { text: { 'kimi-k2': 'OK' } }, { status: { 'qwen3.5:4b': 404 } });
  configure(main, { GATEWAY_MODELS: 'kimi-k2', LOCAL_BASE_URL: local.url, LOCAL_MODEL: 'qwen3.5:4b' });
  const rows = await llm.testAllModels({ timeoutMs: 5000 });
  assert.deepEqual(rows.map((r) => [r.name, r.configured, r.ok]), [
    ['Gemini', false, false],
    ['Custom AI', true, true],
    ['Ollama', true, false],
  ]);
  assert.match(rows[0].error, /No Gemini key/);
  assert.equal(rows[1].model, 'kimi-k2');
  assert.equal(rows[1].reply, 'OK');
  assert.match(rows[2].error, /404/);
  assert.match(rows[2].role, /turned off/, 'the tests run Ollama even when the fallback is off, and say so');
});

test('a 429 says whether it is a rate limit or an empty account', () => {
  const quota = llm._gatewayStatusMessage(429, JSON.stringify({ error: { message: 'Your account org-x is suspended, please check your plan and billing details', type: 'exceeded_current_quota_error' } }), 'Model');
  assert.match(quota, /^Out of quota or balance \(HTTP 429\): Your account org-x is suspended/);
  assert.match(quota, /Waiting will not help/);
  const rate = llm._gatewayStatusMessage(429, '{"error":{"message":"max RPM 3 reached","type":"rate_limit_reached_error"}}', 'Model');
  assert.equal(rate, 'Rate limited (HTTP 429): max RPM 3 reached. The key works, but wait a moment.');
  assert.equal(llm._gatewayStatusMessage(429, '', 'Model'), 'Rate limited (HTTP 429). The key works, but wait a moment.');
});
