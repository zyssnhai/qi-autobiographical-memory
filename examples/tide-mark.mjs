// Fictional notebook. No account, network or existing notebook is used.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeSoulNote, soulNotesPaths } from '../src/soul-notes.mjs';

const book = mkdtempSync(join(tmpdir(), 'qi-tide-'));
let time = Date.parse('2031-04-01T10:00:00Z');

function record(action, fields) {
  const result = writeSoulNote(book, { section: 'beliefs', action, ...fields }, ++time);
  assert.equal(result.ok, true, result.error);
  return result;
}
const add = (text, links = {}) => record('add', { text, ...links }).entry.id;
const read = id => record('review', { id, with_bookmarks: true });
const mark = id => read(id).bookmarks.code;

try {
  const score = add('旧谱扉页上写着，那年春天要在海边首演。');
  const visit = add('我在四月一日到了海边，车票背面有我当天写下的四个音。');
  // The writer explicitly states which editions a conclusion requires.
  const reason = add('我那天到海边，大概是为了听首演。', {
    based_on: [mark(score), mark(visit)]
  });
  const plan = add('明年的首演纪念册里，可以写下这次远行。', {
    based_on: [mark(reason)]
  });
  // A link for reading together carries no assertion of logical dependence.
  const melody = add('我喜欢那四个音里长长的停顿。', { read_with: [mark(score)] });
  const entries = [visit, reason, plan, melody];
  const state = () => entries.map(id => read(id).entry.status);
  const file = soulNotesPaths(book).beliefs;
  const original = readFileSync(file);
  assert.deepEqual(state(), ['active', 'active', 'active', 'active']);

  time += 6 * 86400000;
  record('update', { id: score, expected_version: 1, text: '看清了扉页，首演是在第二年。' });
  assert.deepEqual(state(), ['active', 'tentative', 'tentative', 'active']);
  assert.equal(read(reason).entry.basis.status, 'changed');
  assert.equal(read(plan).entry.basis.status, 'changed');
  assert.deepEqual(readFileSync(file).subarray(0, original.length), original);
  for (const id of entries) {
    const { status, text } = read(id).entry;
    console.log(status === 'active' ? '仍沿用  ' : '待复核  ', text);
  }
} finally {
  rmSync(book, { recursive: true, force: true });
}
