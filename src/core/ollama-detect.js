/**
 * Find a local Ollama and describe it as JobAI settings.
 *
 * Used once, when the first .env is created (a fresh install): if Ollama is
 * running on this PC, it becomes the AI that answers (LLM_PROVIDER=gateway with
 * Ollama's OpenAI-style endpoint), so no key or manual setup is needed. A Gemini
 * key stays optional: added later, it answers interview questions (routing) and
 * is the fallback when Ollama fails.
 */

const DEFAULT_HOST = 'http://127.0.0.1:11434';
// Fits a 4 GB GPU and keeps facts (pay, dates, titles) right; see env.example.
const PREFERRED_MODELS = ['qwen3.5:4b'];
const TIMEOUT_MS = 1500;

/** OLLAMA_HOST may be "host:port", "0.0.0.0:11434" or a full URL. */
function hostUrl(raw = process.env.OLLAMA_HOST) {
  let h = String(raw || '').trim();
  if (!h) return DEFAULT_HOST;
  if (!/^https?:\/\//i.test(h)) h = 'http://' + h;
  try {
    const u = new URL(h);
    // 0.0.0.0 is where Ollama listens, not an address to connect to.
    if (u.hostname === '0.0.0.0') u.hostname = '127.0.0.1';
    if (!u.port && u.protocol === 'http:') u.port = '11434'; // Ollama's default when OLLAMA_HOST names no port
    return `${u.protocol}//${u.host}`;
  } catch (_) {
    return DEFAULT_HOST;
  }
}

/** Chat models only (embedding models cannot answer), preferred one first, then largest. */
function pickModel(models) {
  const chat = (models || []).filter((m) => m && m.name && !/embed/i.test(m.name));
  for (const name of PREFERRED_MODELS) {
    if (chat.some((m) => m.name === name)) return name;
  }
  const sorted = [...chat].sort((a, b) => (b.size || 0) - (a.size || 0));
  return sorted.length ? sorted[0].name : null;
}

/**
 * @returns {Promise<{found: boolean, host: string, model: string|null, models: string[], error?: string}>}
 * `found` with `model: null` means Ollama runs but has no chat model pulled yet.
 */
async function detectOllama({ host = hostUrl(), timeoutMs = TIMEOUT_MS, fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== 'function') return { found: false, host, model: null, models: [], error: 'fetch unavailable' };
  try {
    const res = await fetchImpl(`${host}/api/tags`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { found: false, host, model: null, models: [], error: `HTTP ${res.status}` };
    const body = await res.json();
    const models = Array.isArray(body && body.models) ? body.models : [];
    return { found: true, host, model: pickModel(models), models: models.map((m) => m && m.name).filter(Boolean) };
  } catch (e) {
    return { found: false, host, model: null, models: [], error: e.message };
  }
}

/** The .env settings that make a detected Ollama the default AI (see env.example). */
function ollamaEnv(result) {
  return {
    LLM_PROVIDER: 'gateway',
    GATEWAY_BASE_URL: `${result.host}/v1`,
    GATEWAY_API_KEY: 'ollama', // any text: Ollama ignores it, JobAI needs one to count the provider as set up
    GATEWAY_FORMAT: 'openai',
    GATEWAY_AUTH: 'bearer',
    GATEWAY_MODELS: result.model || PREFERRED_MODELS[0],
    GATEWAY_DISCOVERY: 'false',
    GATEWAY_EFFORT: 'none', // no thinking step, so local answers start quickly
  };
}

/** True when a base URL points at a local Ollama (default port 11434). */
function isLocalOllamaUrl(url) {
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:11434)(\/|$)/i.test(String(url || '').trim());
}

module.exports = { detectOllama, ollamaEnv, pickModel, hostUrl, isLocalOllamaUrl, DEFAULT_HOST, PREFERRED_MODELS };
