/**
 * Local fallback: a model on this PC (Ollama) that steps in when the main AI
 * of a mode is slow, fails, or (in coding mode) gives a broken answer.
 *
 *   Coding (DSA):  main AI (the custom provider, e.g. Kimi) -> Ollama after 5 s
 *   Interview:     Gemini -> Ollama after 2 s
 *
 * "After N s" is a race, not a switch: if the main AI has not started
 * answering by then, Ollama is asked too, and whichever starts answering
 * first is shown; the other request is cancelled. So a fallback never makes an
 * answer slower than the main AI alone.
 *
 * Settings (.env, all optional):
 *   LOCAL_FALLBACK=true|false          on by default
 *   LOCAL_BASE_URL=http://127.0.0.1:11434/v1
 *   LOCAL_MODEL=qwen3.5:4b
 *   LOCAL_WAIT_DSA_MS=5000             coding mode
 *   LOCAL_WAIT_INTERVIEW_MS=2000       interview mode
 *   LOCAL_KEEP_WARM=true               keep the model loaded while the app runs
 */

const { isLocalOllamaUrl } = require('../core/ollama-detect');

const DEFAULT_BASE_URL = 'http://127.0.0.1:11434/v1';
const DEFAULT_MODEL = 'qwen3.5:4b';
const DEFAULT_WAIT = { dsa: 5000, interview: 2000 };

const off = (v) => /^(false|0|off|no)$/i.test(String(v || '').trim());
const ms = (v, fallback) => {
  const n = Number(String(v || '').trim());
  return Number.isFinite(n) && n >= 0 && String(v || '').trim() !== '' ? Math.round(n) : fallback;
};

/**
 * Resolved settings. Before LOCAL_* existed, Ollama was set up as the custom
 * provider (GATEWAY_*); those values are the defaults until LOCAL_* is saved.
 */
function settings(env = process.env) {
  const gatewayIsOllama = isLocalOllamaUrl(env.GATEWAY_BASE_URL);
  const gatewayModel = String(env.GATEWAY_MODELS || '').split(/[,\n]/)[0].trim();
  const baseUrl = (String(env.LOCAL_BASE_URL || '').trim() || (gatewayIsOllama ? String(env.GATEWAY_BASE_URL).trim() : DEFAULT_BASE_URL)).replace(/\/+$/, '');
  return {
    enabled: !off(env.LOCAL_FALLBACK),
    baseUrl,
    model: String(env.LOCAL_MODEL || '').trim() || (gatewayIsOllama && gatewayModel) || DEFAULT_MODEL,
    waitMs: { dsa: ms(env.LOCAL_WAIT_DSA_MS, DEFAULT_WAIT.dsa), interview: ms(env.LOCAL_WAIT_INTERVIEW_MS, DEFAULT_WAIT.interview) },
    keepWarm: !off(env.LOCAL_KEEP_WARM),
  };
}

/** Wait before asking the local model, by mode (anything that is not interview counts as coding). */
function waitFor(s, skill) {
  return String(skill || '').toLowerCase() === 'interview' ? s.waitMs.interview : s.waitMs.dsa;
}

/** Same server? (localhost and 127.0.0.1 are the same Ollama.) */
function sameEndpoint(a, b) {
  const norm = (u) => String(u || '').trim().replace(/\/+$/, '').replace('://localhost', '://127.0.0.1').replace('://[::1]', '://127.0.0.1').toLowerCase();
  return !!a && !!b && norm(a) === norm(b);
}

/** Ollama's own API root (the OpenAI-style URL ends in /v1). */
function apiRoot(baseUrl) {
  return String(baseUrl || '').replace(/\/+$/, '').replace(/\/v1$/, '');
}

const REFUSAL = /^\s*(i('m| am) (sorry|unable)|sorry,? (but )?i|i can(not|'t)|i('m| am) not able|as an ai\b)/i;

/**
 * Why a coding-mode answer looks broken, or '' when it looks fine. Code cannot
 * be checked for correctness here, so this catches what is visibly wrong:
 * nothing came back, the model refused, the answer was cut off inside the
 * code, or a full solution came without any code. Short replies are allowed
 * without code: the prompt asks for one line when the screen is unreadable.
 */
function answerProblem(text, skill) {
  const t = String(text || '').trim();
  if (!t) return 'empty answer';
  if (REFUSAL.test(t)) return 'refused to answer';
  const fences = t.match(/^\s*(```|~~~)/gm) || [];
  if (fences.length % 2 === 1) return 'cut off inside the code';
  if (String(skill || '').toLowerCase() === 'dsa' && fences.length === 0 && t.length > 300) return 'no code in the answer';
  return '';
}

function abortError() {
  const e = new Error('Cancelled: another model answered first');
  e.aborted = true;
  return e;
}

/**
 * Run the main request, and after `waitMs` without any answer text the
 * fallback too; whichever starts answering first wins and the other is
 * cancelled. An error from the main request starts the fallback at once.
 *
 * primary / fallback: (onDelta, signal) => Promise<string>
 * onDelta: receives the winner's text as it streams (null when not streaming;
 *          then "starts answering" means "finished").
 * Resolves { who: 'primary' | 'fallback', text, fallbackStarted, reason }.
 * Rejects when both fail (error.errors = { primary, fallback }), or when the
 * winner fails after its text was shown (error.streamed = true).
 */
function raceAnswers({ primary, fallback, waitMs, onDelta = null, onFallbackStart = () => {} }) {
  return new Promise((resolve, reject) => {
    const ctl = { primary: new AbortController(), fallback: null };
    const errors = {};
    let winner = null;
    let fallbackStarted = false;
    let reason = '';
    let settled = false;
    let timer = null;
    const streamed = { primary: false, fallback: false };

    const settle = (fn, value) => { if (!settled) { settled = true; clearTimeout(timer); fn(value); } };
    const claim = (who) => {
      if (winner) return winner === who;
      winner = who;
      clearTimeout(timer);
      const other = who === 'primary' ? 'fallback' : 'primary';
      if (ctl[other]) ctl[other].abort();
      return true;
    };
    const deltaFor = (who) => (onDelta ? (d) => {
      if (!d || (winner && winner !== who)) return;
      claim(who);
      streamed[who] = true;
      onDelta(d);
    } : null);

    const finish = (who, text) => {
      if (winner && winner !== who) return; // cancelled loser that still resolved
      claim(who);
      settle(resolve, { who, text, fallbackStarted, reason });
    };
    const fail = (who, err) => {
      errors[who] = err;
      if (winner === who) {
        // The winner broke after it started: its text is on screen, so do not switch.
        if (streamed[who]) err.streamed = true;
        return settle(reject, err);
      }
      if (winner) return; // the loser, cancelled
      if (who === 'primary') {
        if (!fallbackStarted) return startFallback('error');
        if (errors.fallback) return bothFailed();
        return; // the fallback is still running
      }
      if (errors.primary) return bothFailed();
      // The fallback failed first: keep waiting for the main AI.
    };
    const bothFailed = () => {
      const e = new Error(`Both failed. Main: ${errors.primary && errors.primary.message}; local: ${errors.fallback && errors.fallback.message}`);
      e.errors = { ...errors };
      settle(reject, e);
    };
    const startFallback = (why) => {
      if (fallbackStarted || winner || settled) return;
      fallbackStarted = true;
      reason = why;
      ctl.fallback = new AbortController();
      try { onFallbackStart(why); } catch (_) { /* a UI notice must not break answering */ }
      Promise.resolve()
        .then(() => fallback(deltaFor('fallback'), ctl.fallback.signal))
        .then((text) => finish('fallback', text), (err) => fail('fallback', err));
    };

    Promise.resolve()
      .then(() => primary(deltaFor('primary'), ctl.primary.signal))
      .then((text) => finish('primary', text), (err) => fail('primary', err));
    if (Number.isFinite(waitMs)) timer = setTimeout(() => startFallback('slow'), Math.max(0, waitMs));
  });
}

module.exports = { settings, waitFor, sameEndpoint, apiRoot, answerProblem, raceAnswers, abortError, DEFAULT_BASE_URL, DEFAULT_MODEL };
