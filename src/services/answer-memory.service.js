const fs = require('fs');
const path = require('path');
const knowledge = require('./knowledge.service');

/**
 * Memory of Gemini's answers, so the local model (Ollama) can reuse them.
 *
 * Every answer Gemini gives is saved to gemini-memory.json in the knowledge
 * folder (JOBAI_KB_DIR) as { question, answer, skill, model, saved }. When a
 * later question shares most of its words with a saved one, that answer is
 * added to the system prompt as a reference, whichever provider answers.
 * Turn off with JOBAI_GEMINI_MEMORY=false.
 */

const FILE = 'gemini-memory.json';
const LIMIT = 500;            // newest entries kept
const MAX_ANSWER = 6000;      // chars stored per answer
const MAX_CONTEXT = 7000;     // chars added to one prompt
const MIN_OVERLAP = 0.6;      // share of the question's words a saved question must contain
const WRAPPER = /^Context: [A-Z_ -]+ analysis request\s*\n\s*Text to analyze:\s*\n/;
const NOT_AN_ANSWER = /^\s*(no question detected|yeah, i'm listening)/i;
// Text attachScreenContext appends to the question; it describes the screen, not the question.
const OCR_PART = /^\s*\[Text read from the screen with OCR\./;
// Questions whose answer depends on what was on the screen at the time.
const SCREEN_REF = /\b(screen|screenshot|on the (left|right)|shown|displayed|(this|that|the above) (question|problem|code|error|output))\b/i;

const str = (v) => (v == null ? '' : String(v)).trim();
const keyOf = (question, skill) => `${skill}|${[...knowledge.tokens(question)].sort().join(' ')}`;

function enabled() {
  return !/^(false|0|off|no)$/i.test(str(process.env.JOBAI_GEMINI_MEMORY));
}

function file(dir = knowledge.kbDir()) {
  return path.join(dir, FILE);
}

let cache = null;

function read(dir) {
  const f = file(dir);
  let stat;
  try { stat = fs.statSync(f); } catch (_) { return []; }
  if (cache && cache.file === f && cache.mtimeMs === stat.mtimeMs && cache.size === stat.size) return cache.list;
  let list = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(f, 'utf8'));
    list = Array.isArray(parsed) ? parsed.filter((x) => x && x.question && x.answer) : [];
  } catch (_) { /* half-written or hand-broken file reads as empty */ }
  cache = { file: f, mtimeMs: stat.mtimeMs, size: stat.size, list };
  return list;
}

function write(list, dir) {
  const f = file(dir);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2));
  fs.renameSync(tmp, f);
  cache = null;
}

/** The question in a Gemini-shaped request: the last user turn's text, unwrapped. */
function questionOf(request) {
  const turns = ((request && request.contents) || []).filter((c) => c && c.role === 'user');
  const last = turns[turns.length - 1];
  const parts = (last && last.parts) || [];
  const hasImage = parts.some((p) => p && p.inlineData);
  const text = parts
    .map((p) => (p && typeof p.text === 'string' && !OCR_PART.test(p.text) ? p.text : ''))
    .join('\n').replace(WRAPPER, '').trim();
  // A screenshot attached automatically to a spoken question is optional: the question is in the words.
  const autoScreen = !!(request && request._imageOptional);
  return { text, hasImage, autoScreen };
}

/**
 * Save one Gemini answer. Skipped for questions that depend on the screen
 * ("solve this" with a screenshot), very short questions and "no question" replies.
 */
function remember(request, answer, { skill = '', model = '', dir } = {}) {
  if (!enabled()) return false;
  const { text, hasImage, autoScreen } = questionOf(request);
  const reply = str(answer);
  if (!text || knowledge.tokens(text).size < 2 || !reply || NOT_AN_ANSWER.test(reply)) return false;
  if (hasImage && (SCREEN_REF.test(text) || (!autoScreen && text.length < 80))) return false;
  const entry = {
    question: text.slice(0, 2000),
    answer: reply.slice(0, MAX_ANSWER),
    skill: str(skill),
    model: str(model),
    saved: new Date().toISOString()
  };
  const list = read(dir).slice();
  const key = keyOf(entry.question, entry.skill);
  const at = list.findIndex((x) => keyOf(x.question, str(x.skill)) === key);
  if (at >= 0) list.splice(at, 1);
  list.push(entry);
  write(list.length > LIMIT ? list.slice(-LIMIT) : list, dir);
  return true;
}

/** Saved answers whose questions match this one closely, best first. */
function matches(question, { skill = '', dir, limit = 2 } = {}) {
  const q = knowledge.tokens(question);
  if (q.size < 2) return [];
  return read(dir)
    .filter((x) => !skill || !x.skill || x.skill === skill)
    .map((x) => {
      const t = knowledge.tokens(x.question);
      let shared = 0;
      for (const w of q) if (t.has(w)) shared++;
      // Both ways, so a long saved question does not match a two-word one.
      const score = Math.min(shared / q.size, shared / Math.max(1, t.size));
      return { item: x, score };
    })
    .filter((m) => m.score >= MIN_OVERLAP)
    .sort((a, b) => b.score - a.score || String(b.item.saved).localeCompare(String(a.item.saved)))
    .slice(0, limit);
}

/** The prompt section for one request, or '' when nothing matches. */
function contextFor(request, { skill = '', dir } = {}) {
  if (!enabled()) return '';
  const { text } = questionOf(request);
  if (!text) return '';
  const found = matches(text, { skill, dir });
  if (!found.length) return '';
  const header = '## Earlier answers (reference)\n' +
    'A stronger model answered these similar questions before. If the current question is the same problem, ' +
    'give that solution (check it, keep the requested language and format). If it differs, use only what applies. ' +
    'Do not mention this section.\n\n';
  let body = '';
  for (const { item } of found) {
    const block = `### Q: ${item.question.slice(0, 600)}\n${item.answer}`;
    const next = body ? `${body}\n\n${block}` : block;
    if (header.length + next.length > MAX_CONTEXT) {
      if (!body) body = block.slice(0, MAX_CONTEXT - header.length);
      break;
    }
    body = next;
  }
  return header + body;
}

module.exports = { enabled, file, remember, matches, contextFor, questionOf, FILE };
