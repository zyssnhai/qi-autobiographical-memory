// 只为检索筛候选。不给文件增加索引或判断副本。一个冻结的原始档案快照对应一套位置表。
// 热卡、同轮副本和手传判断可能原地改变，每次都重查。可见性按本次实际读到的主权状态分隔。
import path from 'node:path';
import { cardSourceKey } from './autobiography/source.mjs';
import { inspectJudgments, judgmentApplies, judgmentPaths } from './memory-judgments.js';
import { privateMessageId } from './private-receipt.js';
import { accountScopeOf, accountTagsAgree } from './qq-account-scope.js';
import { clipText } from './safe-text.js';
import { canonicalJson, computeTextHash, computeTraceHash, deepJudgmentVersion, deepTraceCode, judgmentReference, mapLegacyArchiveRecord, qqReplyOrderUnknown, validTextHash } from './memory-trace.js';
import { originalGap } from './memory-archive-proof.js';
import { archiveSource, memoryReferenceKey, memoryReferenceReader, referenceCardSource, sourceVersion, sourceVisibility, traceIndex } from './memory-source-cache.js';
import { DEFAULT_VISIBILITY_CONTEXT, receiptVersion, referencedBubbles, sameArchiveTurn, visibilityStateCurrent } from './memory-sovereignty.js';
import { buildPairIndex, candidatePositions } from './memory-query-index.js';

const snapshots = new WeakMap();
const MIN_ROWS = 4096;

function addPosition(map, key, pos) {
  const old = map.get(key);
  if (old === undefined) map.set(key, pos);
  else if (typeof old === 'number') map.set(key, [old, pos]);
  else old.push(pos);
}

function positionsFor(map, key) {
  const value = map.get(key);
  return typeof value === 'number' ? [value] : (value ?? []);
}

function directory(rows) {
  let book = snapshots.get(rows);
  if (book) return book;
  const ids = new Map();
  const repeated = new Set();
  const turns = new Map();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (ids.has(row.id)) repeated.add(row.id);
    addPosition(ids, row.id, i);
    if (row.createdAt && row.source && row.conversationKey && row.text) addPosition(turns, row.createdAt, i);
  }
  book = { rows, ids, turns, repeated };
  snapshots.set(rows, book);
  return book;
}

// 一条气泡可以含多行。只能用逐句摘要恢复边界，不能把两个副本里
// 一起写错的旧摘要当作原话，也不能只验证新添的最后一句。
function wholeBubbles(row) {
  const self = row.source === 'qq-self';
  if (!self && row.messageRefs[0]?.text_hash !== computeTextHash(row.text)) return false;
  const content = self ? row.text : row.botReply;
  if (!content) return !self && row.messageRefs.length === 1 && !row.botReplyAt;
  if (typeof content !== 'string' || content.length > 1200 || qqReplyOrderUnknown(row)) return false;
  const parts = referencedBubbles(row, content.split('\n'));
  return !!parts?.length && parts.every(p => p.text && p.text === p.text.trim()) &&
    parts.map(p => p.text).join('\n') === content;
}

// 仅用于核实已经留下的原话。关停之后不会借此恢复拼接资格。
// 在内存中暂时取出关停前的那份文字。不要改变实际收件状态。
function beforeClosure(row) {
  if (row.replyInterrupted !== true || !validTextHash(row.replyClosedOn)) return row;
  const { replyInterrupted, replyClosedOn, ...prior } = row;
  return cardSourceKey(prior) === replyClosedOn && cardSourceKey(row) === replyClosedOn ? prior : row;
}

// 只供核原件。早档已经关停时，后来的每一条答复都要明确引用同一首句；
// 两端的关停依据均须有效。账号归属、语句摘要、前缀、时序与同轮冲突仍另核。
function comparablePair(current, saved) {
  const spoken = beforeClosure(current);
  if (spoken === current || !saved?.replyInterrupted || current.source !== 'qq-owner' ||
      current.platform !== 'qq' || !current.private || !/^private:[^\s]+$/.test(current.conversationKey) ||
      !accountScopeOf(current) || !Array.isArray(current.messageRefs) || !Array.isArray(saved.messageRefs)) return [spoken, saved];
  const first = privateMessageId(saved.messageRefs[0]?.message_id);
  const replies = current.messageRefs.slice(saved.messageRefs.length);
  if (!first || !replies.length || !replies.every(r => r?.reply_to_first === first && /^[a-f0-9]{20}$/.test(r.inbox_key))) {
    return [spoken, saved];
  }
  return [spoken, beforeClosure(saved)];
}

// 两条同一时间起始、同一会话同一侧的记录，不能只凭相同前缀选定续写对象。
// 账号只凭双方一致的逐句归属分开。旧资料缺范围、混入另一账号或缺一条依据时仍留作候选。
function confirmedAccount(row) {
  row = beforeClosure(row);
  const scope = accountScopeOf(row);
  if (!scope || row.qqScope !== scope || row.platform !== 'qq' || row.replyInterrupted || row.mergedFrom?.length ||
      !['qq-owner', 'qq-self'].includes(row.source) || row.isSelf !== (row.source === 'qq-self') ||
      !Array.isArray(row.messageRefs) || !row.messageRefs.length || !scopedMessages(row) || !wholeBubbles(row)) return '';
  return scope;
}

export function otherTurnCandidate(row, item) {
  if (!item || item.id === row.id || item.createdAt !== row.createdAt || item.speaker !== row.speaker ||
      item.source !== row.source || item.conversationKey !== row.conversationKey) return false;
  const a = accountScopeOf(row), b = accountScopeOf(item);
  return !a || !b || a === b || !confirmedAccount(row) || !confirmedAccount(item);
}

function scopedMessages(row) {
  if (!accountTagsAgree(row, row.qqScope)) return false;
  const seen = new Set();
  for (const ref of row.messageRefs) {
    const msg = privateMessageId(ref?.message_id);
    if (!msg || seen.has(msg) || ref.truncated || !validTextHash(ref.text_hash) ||
        (ref.original_text_hash && ref.original_text_hash !== ref.text_hash) ||
        (ref.qq_scope ?? '') !== (row.qqScope ?? '') || accountScopeOf(ref) !== accountScopeOf(row) ||
        !accountTagsAgree(ref, row.qqScope ?? '')) return false;
    seen.add(msg);
  }
  return true;
}

// 只承认在同一边按原顺序追加的完整 QQ 气泡。原件离卡仍走 evidenceGap。
function continuedCard(current, saved) {
  const old = saved.messageRefs, refs = current.messageRefs;
  if (!Array.isArray(old) || !old.length || !Array.isArray(refs) || refs.length <= old.length ||
      !['qq-owner', 'qq-self'].includes(current.source) || current.isSelf !== (current.source === 'qq-self') ||
      current.replyInterrupted || saved.replyInterrupted ||
      !continuedTurn({ ...current, messageRefs: [] }, { ...saved, messageRefs: [] })) return false;
  if (!scopedMessages(current)) return false;
  if (canonicalJson(refs.slice(0, old.length)) !== canonicalJson(old)) return false;
  if (saved.botReply && Date.parse(current.botReplyAt) < Date.parse(saved.botReplyAt)) return false;
  return wholeBubbles(saved) && wholeBubbles(current);
}

// 桌宠只会给一条主人来信补一次答复。原生事件没有 QQ 号，也可能没有消息号。
// 只核两个完整气泡及相同的第一条。答复不成为早档的原话。
function verifiedPetReply(current, saved) {
  const refs = current.messageRefs;
  if (current.source !== 'pet-owner' || current.platform !== 'pet' || current.scope !== 'pet' ||
      current.conversationKey !== 'pet' || current.isSelf || !current.private || current.replyInterrupted || saved.replyInterrupted ||
      !current.botReply || saved.botReply || saved.botReplyAt || !Number.isFinite(Date.parse(current.botReplyAt)) ||
      !(Date.parse(current.botReplyAt) >= Date.parse(current.createdAt)) ||
      !Array.isArray(refs) || refs.length !== 2 || !Array.isArray(saved.messageRefs) || saved.messageRefs.length !== 1 ||
      [current, saved, ...refs].some(r => !r || accountScopeOf(r) || r.qqScope || r.qq_scope || r.payload?.qq_scope) ||
      refs.some((r, i) => r.truncated || r.text_hash !== computeTextHash(i ? current.botReply : current.text) ||
        (r.original_text_hash && r.original_text_hash !== r.text_hash)) ||
      (refs[0].message_id && refs[0].message_id === refs[1].message_id) ||
      canonicalJson(refs[0]) !== canonicalJson(saved.messageRefs[0]) ||
      !continuedTurn({ ...current, messageRefs: [] }, { ...saved, messageRefs: [] })) return false;
  const key = cardSourceKey(saved);
  return !!key && key === cardSourceKey({ ...current, messageRefs: refs.slice(0, 1), botReply: '', botReplyAt: '' });
}

// 允许跨早档核对判断，不能用它把后半句贴回早档或解除撤回。按号查历史另核
// 同轮竞争、本人权限、判断链和写入时留下的原件摘要。
export function verifiedContinuation(current, saved) {
  [current, saved] = comparablePair(current, saved);
  if (current.platform === 'pet') return verifiedPetReply(current, saved);
  const scope = accountScopeOf(current);
  if (!scope || scope !== current.qqScope || scope !== saved.qqScope || !continuedCard(current, saved)) return false;
  const before = cardSourceKey(saved);
  return !!before && before === cardSourceKey({ ...current, text: saved.text, botReply: saved.botReply,
    botReplyAt: saved.botReplyAt, messageRefs: saved.messageRefs });
}

// 第一次认领可能恰在早档与最新答复之间。只从已逐句核过的完整串取前缀，
// 用当时写下的整张原件摘要复核。编号数量和答复时点本身都不是依据。
export function anchoredContinuation(current, saved, timeline) {
  [current, saved] = comparablePair(current, saved);
  const marks = new Set(timeline.map(j => j.reviewed_source ?? j.recorded_source).filter(Boolean));
  if (!marks.size || marks.has(cardSourceKey(saved)) || marks.has(cardSourceKey(current))) return true;
  if (current.messageRefs.length <= saved.messageRefs.length + 1) return false;
  const self = current.source === 'qq-self';
  const parts = referencedBubbles(current, (self ? current.text : current.botReply).split('\n'));
  if (!parts) return false;
  const matches = (count, replyAt, exact) => {
    if (count <= saved.messageRefs.length || count >= current.messageRefs.length) return false;
    const text = parts.slice(0, count - (self ? 0 : 1)).map(p => p.text).join('\n');
    const candidate = { ...current, messageRefs: current.messageRefs.slice(0, count),
      ...(self ? { text } : { botReply: text, botReplyAt: replyAt }) };
    const digest = cardSourceKey(candidate);
    return (exact ? exact === digest : marks.has(digest)) && verifiedContinuation(current, candidate)
      && verifiedContinuation(candidate, saved);
  };
  if (self) {
    // 旧自述不会丢失生成原件摘要所需的时点。只做有界的前缀核对。
    for (let n = saved.messageRefs.length + 1; n < current.messageRefs.length; n++) {
      if (matches(n)) return true;
    }
  } else {
    // 附文更新时会覆盖上一条的 botReplyAt。不能用判断时间、最新时间或猜测补它。
    const checked = new Set();
    for (const entry of timeline) {
      const key = entry.reviewed_source ?? entry.recorded_source;
      if (!entry.source_span || checked.has(key)) continue;
      if (checked.size >= 1200) return false;
      checked.add(key);
      if (matches(entry.source_span.count, entry.source_span.reply_at, key)) return true;
    }
  }
  return false;
}

// 必须在可见性、关键词和按长度去重之前核号。只返回本轮不可单独引用的编号。
// 同一份档案的重复位置随快照重用。热卡能原地修改，不能缓存上次的判断。
export function ambiguousMemoryIds(hot, rows) {
  const book = rows?.length ? directory(rows) : null;
  const blocked = new Set(book?.repeated);
  const seen = new Set();
  for (const row of hot) {
    const id = String(row?.id ?? '').trim();
    if (!id) continue;
    if (seen.has(id)) blocked.add(id);
    seen.add(id);
    const pos = book?.ids.get(id);
    if (typeof pos !== 'number' || blocked.has(id)) continue;
    const saved = book.rows[pos];
    // 旧 qq-private 卡读盘归一时会省去 isOwner。只容许字段缺省，不能借此给正文补署名。
    let current = row;
    if (row.source === 'qq-private' && row.isOwner === undefined && saved.isOwner === true && !row.isSelf) {
      current = { ...row, isOwner: true };
    }
    // refreshInitialState 会给首次互动设置 firstMeet，重新指定时还会把旧标记还原成 event。
    if ((row.kind === 'firstMeet' && row.firstMet === true) || (row.kind === 'event' && saved.kind === 'firstMeet')) {
      current = { ...current, kind: saved.kind };
    }
    const gap = originalGap(current, saved);
    if (!gap) continue;
    // 较短的热卡仍能按独有尾句找回长档。只认逐字前缀，另核来源、附文和逐句依据。
    const [spoken, earlier] = gap === 'content' ? comparablePair(current, saved) : [current, saved];
    if (gap === 'content' && (continuedCard(spoken, earlier) ||
        (spoken.platform === 'pet' && verifiedPetReply(spoken, saved)))) {
      const rival = item => otherTurnCandidate(current, item);
      if (hot.some(rival) || positionsFor(book.turns, current.createdAt).some(i => rival(book.rows[i]))) blocked.add(id);
      continue;
    }
    if (gap === 'content' && (continuedTurn(current, saved)
      || (typeof current.text === 'string' && current.text.trim() && typeof saved.text === 'string'
        && saved.text.length > current.text.length && saved.text.startsWith(current.text)
        && !originalGap({ ...current, text: saved.text }, saved)))) continue;
    blocked.add(id);
  }
  return blocked;
}

// 先用宽条件从严收起可能的副本。真的省略旧编号时，再核发言方、逐句来源及旧答复。
// 热卡可能补了当时没入档的答复。这时保留较全的一份，已有的不同回复不能覆盖。
function coveredByHot(hot, old) {
  if (['messageId', 'message_id', 'original_text_hash'].some(k => (hot[k] ?? '') !== (old[k] ?? ''))) return false;
  return !originalGap(hot, { ...old, id: hot.id,
    ...(!old.botReply && hot.botReply && { botReply: hot.botReply, botReplyAt: hot.botReplyAt }) });
}

function overlap(book, hot, gate, context) {
  const duplicates = new Set();
  const hiddenTwins = new Set();
  for (const item of hot) {
    if (!item?.createdAt || !item.source || !item.conversationKey || !item.text) continue;
    for (const pos of positionsFor(book.turns, item.createdAt)) {
      const row = book.rows[pos];
      if (!sameArchiveTurn(item, row)) continue;
      if (item.id !== row.id && coveredByHot(item, row)) duplicates.add(row.id);
      if (!gate.isVisible(row, context) || !gate.isVisible(item, context)) {
        hiddenTwins.add(row.id);
        hiddenTwins.add(item.id);
      }
    }
  }
  return { duplicates, hiddenTwins };
}

function population(book, { gate, context, full, journal, history, owner, isPrivate }) {
  const slot = full ? 'full' : 'kept';
  const selection = sourceVisibility(book.rows, gate, context);
  const key = full ? '' : owner;
  const prior = book[slot];
  // 仅内部的只读判断日志快照有稳定身份。自行传入的 Map 不复用旧的 keep 筛选。
  if (prior?.selection === selection && prior.key === key && (full || (journal && prior.journal === journal))) return prior;
  const mask = new Uint8Array(book.rows.length);
  let count = 0;
  for (let i = 0; i < book.rows.length; i++) {
    const row = book.rows[i];
    if (row.privacyDomain === 'private_self' && context.origin !== 'her_explicit_unseal') continue;
    if (!full) {
      const latest = history?.get(row.id)?.at(-1);
      if (latest?.keep !== true || !isPrivate(row, owner) || !judgmentApplies(row, latest)) continue;
    }
    if (!selection.has(i)) continue;
    mask[i] = 1;
    count++;
  }
  const view = { key, selection, mask, count, journal: full ? null : journal };
  if (full || journal) book[slot] = view;
  return view;
}

function narrow(book, terms, bodyOf, journal, reason) {
  if (!terms?.length || book.rows.length < MIN_ROWS) return null;
  if (!reason) {
    book.text ??= buildPairIndex(book.rows.length, (i) => bodyOf(book.rows[i]));
    return candidatePositions(book.text, terms);
  }
  if (!journal) return null;
  if (book.why?.journal !== journal) {
    const textAt = (i) => {
      const row = book.rows[i], latest = journal.history.get(row.id)?.at(-1);
      return latest?.why && judgmentApplies(row, latest) ? latest.why : '';
    };
    book.why = { journal, index: buildPairIndex(book.rows.length, textAt, { maxEntries: 2 * 1024 * 1024 }) };
  }
  return candidatePositions(book.why.index, terms);
}

/** count 是本轮可搜索的档案数，和线索是否命中无关。候选仍按文件顺序过闸、核对和打分。 */
export function archiveQuery(rows, hot, options) {
  const { gate, context, full, card, bodyOf, journal } = options;
  const book = directory(rows);
  const { duplicates, hiddenTwins } = overlap(book, hot, gate, context);
  for (const id of ambiguousMemoryIds(hot, rows)) hiddenTwins.add(id);
  const base = population(book, options);
  const skip = new Set();
  for (const id of hiddenTwins) {
    for (const pos of positionsFor(book.ids, id)) if (base.mask[pos]) skip.add(pos);
  }
  // 同号热卡常含续答，日常保留项不能重复进入。主动查找仍可命中更长的旧档正文。
  for (const current of hot) {
    if (!current?.id) continue;
    for (const pos of positionsFor(book.ids, current.id)) {
      if (!base.mask[pos]) continue;
      if (!full || !gate.isVisible(current, context)
        || (card && String(rows[pos].text ?? '').length <= String(current.text ?? '').length)) skip.add(pos);
    }
  }
  return {
    count: base.count - skip.size,
    hiddenTwins,
    select({ terms = null, directId = '', reason = false, preferHot = false, unsealedOnly = false } = {}) {
      const ordinary = unsealedOnly ? sourceVisibility(book.rows, gate, DEFAULT_VISIBILITY_CONTEXT) : null;
      const positions = directId ? positionsFor(book.ids, directId) : narrow(book, terms, bodyOf, journal, reason);
      const found = [];
      const visit = (i) => {
        if (!base.mask[i] || ordinary?.has(i) || skip.has(i)) return;
        const row = rows[i];
        if (preferHot && duplicates.has(row.id)) return;
        if (gate.isVisible(row, context)) found.push(row);
      };
      if (positions === null) {
        for (let i = 0; i < rows.length; i++) visit(i);
      } else {
        for (const pos of positions) visit(pos);
      }
      return found;
    },
  };
}

// 词典和梗概只映射命中的老档案。保留文件次序、原有域和逐句依据，交回调用方过闸。
export function legacyReferences(file, wanted) {
  const found = new Map();
  if (!file || !wanted.size) return found;
  const source = archiveSource(file);
  if (!source) return found;
  const book = directory(source.rows);
  for (const id of wanted) {
    const positions = positionsFor(book.ids, id);
    if (positions.length > 1) found.set(id, null); // 重号不能靠先后顺序选原件
    else if (positions.length) found.set(id, mapLegacyArchiveRecord(book.rows[positions[0]]));
  }
  return found;
}

// 早期收件有先封存第一句、后在热卡续写的情形。只为定位判断核对唯一原件，
// 不把续句作为旧证据输出，也不改变离卡或恢复时对完整原文的要求。
export function continuedTurn(current, first) {
  if (![current.createdAt, current.speaker, current.source, current.conversationKey, first.text]
    .every(value => typeof value === 'string' && value.trim()) || !Number.isFinite(Date.parse(current.createdAt))) return false;
  const extendsText = (longer, shorter) => typeof longer === 'string' && typeof shorter === 'string'
    && longer.startsWith(shorter + '\n') && longer.slice(shorter.length).trim().length > 0;
  const moreSpeech = current.isSelf === true && extendsText(current.text, first.text) && !current.botReply && !first.botReply;
  const moreReply = !current.isSelf && first.text === current.text && typeof current.botReply === 'string'
    && current.botReply.trim() && (!first.botReply || extendsText(current.botReply, first.botReply));
  if (!moreSpeech && !moreReply) return false;
  if (current.messageRefs?.length || first.messageRefs?.length || current.mergedFrom?.length || first.mergedFrom?.length) return false;
  return !originalGap(current, { ...first, text: current.text, botReply: current.botReply,
    ...(moreReply ? { botReplyAt: current.botReplyAt } : {}) });
}

// 有的判断在第一次封存前就已写下。原迹里的逐句编号给出唯一切点，
// 判断日志另留整张卡的摘要。二者都对上才接受该候选，不用摘录猜原文。
export function matchesReflectedSource(current, saved, chosen, ref, other) {
  const key = chosen.reviewed_source ?? chosen.recorded_source;
  const matches = item => !!key && !!item && key === cardSourceKey(item) &&
    canonicalJson(judgmentReference(item.id, item)) === canonicalJson(ref);
  if (matches(current) || matches(saved)) return true;
  [current, saved] = comparablePair(current, saved);
  if (other || current.replyInterrupted || current.mergedFrom?.length) return false;
  const count = ref.messageRefs?.length, self = current.source === 'qq-self';
  if (current.platform === 'pet') {
    if (count !== 1 || !Array.isArray(current.messageRefs)) return false;
    const first = { ...current, messageRefs: current.messageRefs.slice(0, 1), botReply: '', botReplyAt: '' };
    return matches(first) && verifiedPetReply(current, first);
  }
  if (!count || count >= current.messageRefs?.length || !confirmedAccount(current)) return false;
  if (!self && count > 1 && chosen.source_span?.count !== count) return false;
  const parts = referencedBubbles(current, (self ? current.text : current.botReply).split('\n'));
  if (!parts) return false;
  const text = parts.slice(0, count - (self ? 0 : 1)).map(p => p.text).join('\n');
  const earlier = { ...current, messageRefs: current.messageRefs.slice(0, count),
    ...(self ? { text } : { botReply: text, botReplyAt: count > 1 ? chosen.source_span.reply_at : '' }) };
  if (!matches(earlier) || !verifiedContinuation(current, earlier)) return false;
  if (!saved || saved === current || !originalGap(current, saved)) return true;
  return count > saved.messageRefs.length ? verifiedContinuation(earlier, saved) : verifiedContinuation(saved, earlier);
}

// 深思里的摘录是归一空白、最多 30 字的片段。只按写者的规则和完整卡片核边界。
// 旧记录没绑定署名，须查看热卡和早档两处。只在一处找到了同样的话，仍不给署名。
function reflectionSource(record, ref, hot, saved) {
  const row = hot ?? saved;
  if (!row || !validTextHash(ref.content_hash)) return;
  const bound = Object.hasOwn(ref, 'card_role') || Object.hasOwn(ref, 'card_key');
  if (!bound && !(hot && saved)) return;
  if (hot && saved) {
    const gap = originalGap(hot, saved);
    if (gap && (gap !== 'content' || !continuedTurn(hot, saved))) return;
    if (['messageId', 'message_id', 'original_text_hash'].some(k => (hot[k] ?? '') !== (saved[k] ?? ''))) return;
  }
  const { card_key, card_role, ...basis } = judgmentReference(row.id, row);
  if (!card_key || card_role === 'unknown') return;
  const check = bound ? { ...basis, card_role, card_key } : basis;
  if (canonicalJson(ref) !== canonicalJson(check)) return;
  const messages = row.messageRefs ?? [];
  if (messages.some(m => !validTextHash(m.text_hash) || (m.qq_scope && m.qq_scope !== basis.qqScope))) return;
  if (messages.length && (card_role === 'owner'
    ? messages[0].text_hash !== computeTextHash(row.text)
    : !referencedBubbles(row, row.text.replace(/\r\n/g, '\n').trim().split('\n')))) return;
  const quote = clipText(row.text, 30);
  const prefix = '对「' + quote + '」';
  if (!record.payload.text.startsWith(prefix + '想了很久')) return;
  return { role: card_role, bound, end: prefix.length, shortened: quote !== row.text };
}

function offerSources(dir) {
  const card = referenceCardSource(dir);
  const archive = archiveSource(path.join(dir, 'memory-card-full.jsonl'));
  if (!card || archive?.incomplete) return;
  return {
    card, archive,
    current: () => sourceVersion(path.join(dir, 'memory-card.json'), { digest: true }) === card.stamp &&
      archiveSource(path.join(dir, 'memory-card-full.jsonl')) === archive,
  };
}

// 私下回看时才需要这一页。判断正文只从同一版日志读取一次，
// 只取有深思指向的编号。缓存候选，不缓存任何读权或一次放行结论。
const hintJournals = new WeakMap();
function hintSeries(dir, index) {
  const file = judgmentPaths(dir).file;
  const key = sourceVersion(file, { digest: true });
  if (!key) return;
  const prior = hintJournals.get(index);
  if (prior?.key === key) return prior;
  const wanted = new Set();
  for (const trace of index.values()) {
    const p = trace?.provenance;
    if (p?.judgment_version && p.judgment_source?.id) wanted.add(p.judgment_source.id);
  }
  const byId = new Map();
  const checked = inspectJudgments(dir, {
    verifyRows: [], expectedContent: key,
    visitRecorded(entry) {
      if (!wanted.has(entry.id)) return;
      if (!byId.has(entry.id)) byId.set(entry.id, []);
      byId.get(entry.id).push(entry);
    },
  });
  if (checked.unreadable || checked.malformed || sourceVersion(file, { digest: true }) !== key) return;
  for (const id of checked.unverified) byId.delete(id);
  const found = { key, file, byId };
  hintJournals.set(index, found);
  return found;
}

export function reflectedPosition(original, current, saved, other, timeline) {
  const { judgment_source: ref, judgment_version: stamp } = original.provenance;
  let position = 0;
  for (const [i, entry] of timeline.entries()) {
    if (!entry.view_id || deepJudgmentVersion(entry, ref, original.payload.text) !== stamp) continue;
    if (position || !matchesReflectedSource(current, saved, entry, ref, other)) return 0;
    position = i + 1;
  }
  return position;
}

// 提示和兑现用同一份原件、同一版次判据。仍需在真正取用时重核。
// 有些读者只需要署名，不为它们打开判断日志。
function canOffer(dir, file, record, gate, hot, saved, sources) {
  const row = hot ?? saved;
  if (!sources?.card || !row || typeof row.text !== 'string' || !row.text.trim()) return false;
  const traces = traceIndex(file);
  if (traces.get(record.trace_id) !== record) return false;
  const source = hintSeries(dir, traces);
  const timeline = source?.byId.get(row.id);
  if (!timeline) return false;
  let other = false;
  const allowed = item => {
    if (otherTurnCandidate(row, item)) other = true;
    return (item?.id !== row.id && !sameArchiveTurn(row, item)) || gate.isVisible(item, DEFAULT_VISIBILITY_CONTEXT);
  };
  const here = sources.card.rows.filter(item => item?.id === row.id);
  if (here.length !== (hot ? 1 : 0) || (hot && originalGap(hot, here[0])) ||
      !sources.card.rows.every(allowed)) return false;
  if (saved && !sources.archive) return false;
  if (sources.archive) {
    const book = directory(sources.archive.rows);
    const where = positionsFor(book.ids, row.id);
    if (where.length !== (saved ? 1 : 0) || (saved && originalGap(saved, book.rows[where[0]]))) return false;
    for (const n of positionsFor(book.turns, row.createdAt)) if (!allowed(book.rows[n])) return false;
  }
  const gap = hot && saved && originalGap(hot, saved);
  if (gap && (other || gap !== 'content' || (!continuedTurn(hot, saved) &&
      !(verifiedContinuation(hot, saved) && anchoredContinuation(hot, saved, timeline))))) return false;
  return reflectedPosition(record, row, saved, other, timeline) > 0 &&
    traceIndex(file) === traces && sources.current() &&
    sourceVersion(source.file, { digest: true }) === source.key;
}

// 仅在已经能看的内省里给摘录加来源提示。识别失败不会从姓名、引号或“我”字猜。
// 可复用的是这轮的查表器。主动看私密原迹时可附本册的回看码，不回传卡号、原件摘要或原卡全文。
export function reflectionReader(file, gate, context) {
  let lookup, sources;
  return record => {
    if (record?.provenance?.source_type !== 'first_hand_internal' ||
        record.payload?.kind !== 'memory_judge.deep_reflection') return {};
    const uncertain = { reflection: { role: 'unknown' } };
    const ref = record.provenance.judgment_source;
    if (!file || path.basename(file) !== 'traces.jsonl' || !ref?.id ||
        record.epistemic_degraded || record.privacy_domain !== 'private_self' ||
        record.epistemic?.claim_level !== 'internal_experience' || record.provenance.channel !== record.payload.kind ||
        !gate.isVisible(record, context)) return uncertain;
    try {
      const dir = path.dirname(file);
      if (!receiptVersion(gate.state, dir)) return uncertain;
      const original = traceIndex(file).get(record.trace_id);
      if (!original || original.epistemic_degraded || !gate.isVisible(original, context) ||
          record.content_hash !== computeTraceHash(record) || memoryReferenceKey(original) !== memoryReferenceKey(record)) return uncertain;
      lookup ??= memoryReferenceReader(dir, gate, context);
      const hot = lookup(ref.id, { view: 'card' })?.legacy_raw;
      const saved = lookup(ref.id, { view: 'archive' })?.legacy_raw;
      const reflection = reflectionSource(record, ref, hot, saved);
      if (!visibilityStateCurrent(gate.state, dir)) return uncertain;
      const result = reflection ? { reflection } : uncertain;
      if (context?.channel === 'internal' && context.origin === 'her_explicit_unseal' &&
          (hot || saved) && [hot, saved].every(row => !row || gate.isVisible(row, DEFAULT_VISIBILITY_CONTEXT)) &&
          gate.isVisible(original, { channel: 'internal', origin: 'system' })) {
        const code = deepTraceCode(dir, original);
        if (code && canOffer(dir, file, original, gate, hot, saved, sources ??= offerSources(dir)) &&
            visibilityStateCurrent(gate.state, dir)) return { ...result, reflection_code: code };
      }
      return result;
    } catch { return uncertain; }
  };
}
