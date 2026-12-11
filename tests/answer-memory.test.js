const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const memory = require('../src/services/answer-memory.service');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'jobai-mem-'));
const req = (text, extraParts = []) => ({ contents: [{ role: 'user', parts: [{ text }, ...extraParts] }] });
const wrapped = (text) => req(`Context: DSA analysis request\n\nText to analyze:\n${text}`);

test('memory: saves a Gemini answer and finds it for the same question', () => {
  const dir = tmp();
  assert.ok(memory.remember(wrapped('Reverse a linked list in place'), '```cpp\nNode* rev(Node* h){...}\n```', { skill: 'dsa', model: 'gemini-x', dir }));
  const list = JSON.parse(fs.readFileSync(path.join(dir, memory.FILE), 'utf8'));
  assert.equal(list.length, 1);
  assert.equal(list[0].question, 'Reverse a linked list in place');
  assert.equal(list[0].skill, 'dsa');

  const section = memory.contextFor(req('how do I reverse a linked list in place?'), { skill: 'dsa', dir });
  assert.match(section, /Earlier answers/);
  assert.match(section, /Node\* rev/);
});

test('memory: unrelated or other-mode questions get nothing', () => {
  const dir = tmp();
  memory.remember(req('Reverse a linked list in place'), 'answer', { skill: 'dsa', dir });
  assert.equal(memory.contextFor(req('Find the longest palindromic substring'), { skill: 'dsa', dir }), '');
  assert.equal(memory.contextFor(req('Reverse a linked list in place'), { skill: 'interview', dir }), '');
});

test('memory: same question replaces the old answer; junk is not saved', () => {
  const dir = tmp();
  memory.remember(req('Two sum problem using hash map'), 'old', { skill: 'dsa', dir });
  memory.remember(req('two sum problem using hash map'), 'new', { skill: 'dsa', dir });
  assert.equal(memory.remember(req('hi there'), 'hello', { skill: 'dsa', dir }), false);
  assert.equal(memory.remember(req('What is a binary search tree'), 'No question detected.', { skill: 'dsa', dir }), false);
  assert.equal(memory.remember(req('solve this', [{ inlineData: { data: 'x' } }]), 'code', { skill: 'dsa', dir }), false);
  const list = JSON.parse(fs.readFileSync(path.join(dir, memory.FILE), 'utf8'));
  assert.deepEqual(list.map((x) => x.answer), ['new']);
});

test('memory: spoken questions with an automatic screenshot are saved without the OCR text', () => {
  const dir = tmp();
  const spoken = (text) => {
    const r = req(text, [
      { inlineData: { data: 'x' } },
      { text: '\n\n[Text read from the screen with OCR. It may contain mistakes.]\nFile Edit View Terminal' }
    ]);
    Object.defineProperty(r, '_imageOptional', { value: true });
    return r;
  };
  assert.ok(memory.remember(spoken('Why should we hire you?'), 'Because...', { skill: 'interview', dir }));
  assert.equal(memory.remember(spoken('solve this'), 'code', { skill: 'dsa', dir }), false);
  assert.equal(memory.remember(spoken('Can you fix the error shown on screen'), 'fix', { skill: 'dsa', dir }), false);
  const list = JSON.parse(fs.readFileSync(path.join(dir, memory.FILE), 'utf8'));
  assert.deepEqual(list.map((x) => x.question), ['Why should we hire you?']);
  assert.match(memory.contextFor(spoken('why should we hire you'), { skill: 'interview', dir }), /Because/);
});

test('memory: JOBAI_GEMINI_MEMORY=false turns it off', () => {
  const dir = tmp();
  process.env.JOBAI_GEMINI_MEMORY = 'false';
  try {
    assert.equal(memory.remember(req('Reverse a linked list in place'), 'x', { dir }), false);
  } finally {
    delete process.env.JOBAI_GEMINI_MEMORY;
  }
});
