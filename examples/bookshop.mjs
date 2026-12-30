// Four synthetic turns, eight independent queries, no model or network.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ingestMessagesToTraces } from '../src/memory-est.js';
import { recallStateTags } from '../src/memory-phenomenology.js';
import { buildRecallInjection, keywordQuery } from '../src/memory-recall-inject.js';
import { appendSovereigntyEvent } from '../src/memory-sovereignty.js';
import { accountKey } from '../src/qq-account-scope.js';

const memories = [
  ['来客', '海边书店，我不开心。'],
  ['本方', '海边书店，我很开心。'],
  ['来客', '海边书店，她很开心。'],
  ['来客', '海边书店，我特别开心。'],
];

export const questions = [
  '海边书店，我不开心。',
  '海边书店，我特别开心。',
  '海边书店，我妈 特别开心。',
  '海边书店，她很开心。',
  '海边书店，她说“我很开心”。',
  '海边书店，你开心吗？',
  '海边书店，我特别难过。',
  '海边书店，我没那么开心。',
];

export function replay(query, { shield = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qi-bookshop-'));
  try {
    const card = { version: 1, records: [] };
    writeFileSync(join(dir, 'memory-card.json'), JSON.stringify(card));
    const account = accountKey('801'), key = 'private:123';
    const ids = memories.map(([name, text], i) => {
      const isSelf = name === '本方';
      const at = Date.UTC(2031, 3, 2 + i, 9);
      const message = {
        messageId: String(100 + i), at: new Date(at).toISOString(), text,
        platform: 'qq', qqScope: account, conversationKey: key, kind: 'private',
        private: true, isOwner: !isSelf, isSelf, senderId: isSelf ? '801' : '123',
        sender: isSelf ? '我' : '来客',
      };
      const result = ingestMessagesToTraces({
        memoryDir: dir, messages: [message], now: at + 3600000, flushAll: true,
      });
      assert.equal(result.committed.length, 1);
      return result.committed[0].trace.trace_id;
    });
    const path = join(dir, 'traces.jsonl');
    const before = readFileSync(path);
    if (shield) {
      appendSovereigntyEvent(join(dir, 'sovereignty.jsonl'), {
        target_id: ids[3], origin: 'her', op: 'set_shield', value: true,
      });
    }
    const result = buildRecallInjection({
      query, memoryDir: dir, card, account, originalAccount: account,
      ownerPrivateKey: key, sessionKey: key, now: Date.UTC(2031, 3, 12, 9),
      delivery: { key: query, pending: () => false },
    });
    assert.deepEqual(readFileSync(path), before);
    // Show the two intermediate signals separately from what was selected.
    // A label alone never proves that a particular passage was promoted.
    return {
      query, keywords: keywordQuery(query), cues: recallStateTags(query),
      passages: result.text.split('\n').filter(line => line.startsWith('- ')),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const results = questions.map(query => replay(query));
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(results, null, 2));
  } else {
    for (const { query, keywords, cues, passages } of results) {
      console.log('\n来信　' + query);
      console.log('词面　' + keywords + '　　自述线索　' + (cues.join(', ') || '无'));
      console.log(passages.join('\n') || '未选中旧话');
    }
    console.log('\n收起来客的第四条记录，重放第二封来信');
    console.log(replay(questions[1], { shield: true }).passages.join('\n') || '未选中旧话');
  }
}
