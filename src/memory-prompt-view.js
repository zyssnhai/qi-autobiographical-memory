// 检索和静默整理共用同一个只读入口。传入卡片、会话或任一来源改变都要重新核对。
// 不在此决定是否可以显示。每条原件还要通过本次读者和主权检查。
import fs from 'node:fs';
import path from 'node:path';
import { sourceVersion, archiveSource, promptArchiveBatches, traceIndex, traceSource } from './memory-source-cache.js';
import { promptVisibilityContext } from './memory-sovereignty.js';

const cardCache = new Map(); // file -> { key, card }

function loadCard(memoryDir) {
  const file = path.join(String(memoryDir), 'memory-card.json');
  try {
    const key = sourceVersion(file);
    // 新角色可能只有原迹，尚无热卡。读坏的热卡仍返回 null，不能视作空白。
    if (!key) { cardCache.delete(file); return { records: [] }; }
    const hit = cardCache.get(file);
    if (hit && hit.key === key) return hit.card;
    const card = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file)));
    if (sourceVersion(file) !== key) return null;
    cardCache.set(file, { key, card });
    if (cardCache.size > 4) cardCache.delete(cardCache.keys().next().value);
    return card;
  } catch {
    return null;
  }
}

// 固定本次提示可用的三种来源。只有本模块自己读的热卡，以及
// 完全相同的只读档案和读者能复用。外部传入的可变对象每次重新核对。
const promptViews = new WeakMap();
export function openPromptView(dir, { ownerPrivateKey, account, originalAccount, card: supplied } = {}) {
  const card = supplied ?? loadCard(dir);
  const reusable = supplied == null;
  const archive = archiveSource(path.join(dir, 'memory-card-full.jsonl'));
  const traces = traceSource(path.join(dir, 'traces.jsonl'));
  if (archive?.incomplete || traces?.incomplete || !Array.isArray(card?.records)) return null;
  const prior = reusable && promptViews.get(card);
  if (prior && prior.archive === archive && prior.traces === traces && prior.ownerPrivateKey === ownerPrivateKey &&
      prior.account === account && prior.originalAccount === originalAccount) return prior;
  const context = promptVisibilityContext([card.records, ...promptArchiveBatches(archive), traces?.rows ?? []],
    { ownerPrivateKey, account, originalAccount });
  const file = path.join(dir, 'traces.jsonl');
  const byId = traces && traceIndex(file);
  if (traces && traceSource(file) !== traces) return null;
  const view = { archive, traces, ownerPrivateKey, account, originalAccount, context, card, byId };
  if (reusable) promptViews.set(card, view);
  return view;
}
