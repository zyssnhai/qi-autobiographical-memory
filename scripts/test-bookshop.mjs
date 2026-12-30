// Synthetic prompts only. Exercise the same public modules as the example.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { questions, replay } from '../examples/bookshop.mjs';
import { moodCongruence, recallStateTags } from '../src/memory-phenomenology.js';

const rows = questions.map(q => replay(q));
const withdrawn = replay(questions[1], { shield: true });
test('直接否定保留原词。地点相同的另一方仍可能排在第二条', () => {
  const row = rows[0];
  assert.match(row.keywords, /不开心/u);
  assert.doesNotMatch(row.keywords, /(^| )开心( |$)/u);
  assert.deepEqual(row.cues, []);
  assert.match(row.passages[0], /来客：海边书店，我不开心。/u);
  assert.match(row.passages[1], /本方曾发出：海边书店，我很开心。/u);
});
test('直接表达与转述得到同一组关键词，优先项不同', () => {
  assert.deepEqual(rows[1].cues, ['joy']);
  assert.match(rows[1].passages[0], /来客：海边书店，我特别开心。/u);
  for (const row of rows.slice(2, 6)) {
    assert.equal(row.keywords, rows[1].keywords);
    assert.deepEqual(row.cues, []);
    assert.doesNotMatch(row.passages[0], /来客：海边书店，我特别开心。/u);
  }
});
test('收起后重读同一句，已收起的文字不会再次出现', () => {
  assert.ok(withdrawn.passages.length);
  assert.doesNotMatch(withdrawn.passages.join('\n'), /特别开心/u);
});
test('识别难过也不给同类旧事加分，含蓄否定仍可能提取“开心”', () => {
  assert.deepEqual(rows[6].cues, ['sad']);
  assert.equal(moodCongruence(rows[6].cues, ['sad']), 0);
  assert.deepEqual(rows[7].cues, []);
  assert.match(rows[7].keywords, /开心/u);
});
test('手动简写和自然来信分开，问句、假设、引语不推断', () => {
  assert.deepEqual(recallStateTags('那家书店 好开心'), []);
  assert.deepEqual(recallStateTags('那家书店 好开心', { keywordInput: true }), ['joy']);
  for (const s of ['我特别难过吗', '我不喜欢', '如果我很开心', 'She is happy.', 'I am not happy.', '“I am happy.”']) {
    assert.deepEqual(recallStateTags(s), [], s);
  }
  assert.deepEqual(recallStateTags('I am very happy.'), ['joy']);
});
test('离线读本中的来信、词面、自述线索和所选原句逐条对得上', () => {
  const html = readFileSync(new URL('../examples/bookshop.html', import.meta.url), 'utf8');
  const blocks = [...html.matchAll(/<article\b[^>]*>([\s\S]*?)<\/article>/g)];
  assert.equal(blocks.length, rows.length + 1);
  for (const [i, row] of [...rows, withdrawn].entries()) {
    const shown = [...blocks[i][1].matchAll(/<(?:q|code|li)>([^<]*)<\//g)].map(m => m[1]);
    assert.deepEqual(shown, [row.query, row.keywords, row.cues.join(', ') || '无',
      ...row.passages.map(line => line.replace(/^- \d{4}-\d{2}-\d{2} /u, ''))]);
  }
});
