/**
 * 搜索和派生材料核对共用同一份文件快照。只保留进程内的原件，未附任何读者的
 * 权限、判断或排序。这里不放行内容，调用方仍须逐项过闸。
 */
import path from 'node:path';
import { statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { storedSendFields } from './memory-tape-fields.js';
import { accountScopeOf } from './qq-account-scope.js';
import { promptReaderKey, receiptVersion, visibilityFingerprint } from './memory-sovereignty.js';
import { dialogueReceipts, receiptAttribution } from './memory-inbox.js';
import { computeTextHash, computeTraceHash, freezeReadRecord, qqReplyOrderUnknown, mapLegacyArchiveRecord, readMemoryLines, readVersionedFile,
  readTracesWithIntegrityCheck, sourceReadBinding, sourceVersion, traceTurnLayout, validTextHash } from './memory-trace.js';
export { sourceVersion };

/** 一份提示一次使用。先取版再读，临提交只复核实际读过的来源。
 * 缺件也是版本；可选材料连取版都失败时由读者整段跳过，不给旧文兜底。
 * 同一文件再次被用到时，不能把首次取版覆盖成新版本。 */
export function promptReadSet() {
  const versions = new Map();
  const selections = [];
  const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const version = file => sourceVersion(file, { digest: true });
  return {
    watch(...files) {
      const added = files.filter(file => !versions.has(file)).map(file => [file, version(file)]);
      for (const [file, value] of added) versions.set(file, value);
    },
    // 候选本里一条没用到的变化不应挤掉另一条到时提醒。仅当候选文件变过，
    // 用原时点和占位前的条件重算。比较展示内容和收据，不给改过的那一版沿用旧收据。
    select(files, prepare) {
      const snapshot = () => JSON.stringify(files.map(version));
      const before = snapshot();
      const result = prepare();
      // 挑选前后两版不同时，纵然后来又退回，也必须重算。
      const stable = before === snapshot();
      const expected = digest(result);
      selections.push(() => {
        const now = snapshot();
        return (stable && now === before) || (digest(prepare()) === expected && now === snapshot());
      });
      return result;
    },
    current() {
      try {
        for (const same of selections) if (!same()) return false;
        for (const [file, value] of versions) if (version(file) !== value) return false;
        return true;
      } catch { return false; }
    },
  };
}

const archives = new Map();
const traces = new Map();

// 各版仍有自己的整表与过闸缓存。只有不可改的原始行可以按块共享，
// 不保留上一版快照的引用。新加的限制仍能跨块收起旧件。
const archiveParts = new WeakMap();
const PART_ROWS = 4096;
export function promptArchiveBatches(archive) {
  return archive ? archiveParts.get(archive)?.parts ?? [archive.rows] : [];
}
function rememberParts(source, prior, next) {
  const parts = [];
  for (let i = 0; i < source.rows.length; i += PART_ROWS) {
    const previous = prior?.parts[parts.length];
    parts.push(previous?.length === PART_ROWS ? previous : Object.freeze(source.rows.slice(i, i + PART_ROWS)));
  }
  archiveParts.set(source, { parts: Object.freeze(parts), next });
}

function parseArchive(file, expected, visit, append) {
  const rows = [];
  let incomplete = false;
  for (const line of readMemoryLines(file, expected, append)) {
    if (line === null) { incomplete = true; continue; }
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (!row?.id) { incomplete = true; continue; }
      if (visit) visit(row);
      else rows.push(freezeReadRecord(row));
    } catch { incomplete = true; }
  }
  return { rows: Object.freeze(append?.reused ? append.rows.concat(rows) : rows), incomplete };
}

function parseTraces(file, expected) {
  const { records, corrupted, missing } = readTracesWithIntegrityCheck(file, { immutable: true, expected });
  // 可解析但降级的原迹仍在 records 里，会检查其来源。无法解析的行则不能证明引用可见。
  const incomplete = missing || corrupted.some((r) => ['invalid_utf8', 'json_parse_error', 'not_an_object'].includes(r.reason));
  return { rows: Object.freeze(records), incomplete };
}

function snapshot(cache, file, parse) {
  const key = sourceVersion(file);
  if (!key) { cache.delete(file); return null; }
  const hit = cache.get(file);
  if (hit?.key === key) return hit;
  cache.delete(file);
  const prior = !hit?.incomplete && archiveParts.get(hit);
  const append = cache === archives ? { prior: prior?.next, rows: hit?.rows } : undefined;
  const loaded = Object.freeze({ key, ...parse(file, sourceReadBinding(file, key), undefined, append) });
  if (key !== sourceVersion(file)) throw new Error('记忆文件读取期间发生变化');
  if (append) rememberParts(loaded, append.reused ? prior : null, append.next);
  selections.set(loaded.rows, {});
  cache.set(file, loaded);
  if (cache.size > 4) cache.delete(cache.keys().next().value);
  return loaded;
}

// For a historical read pinned to a specific content digest. A cached
// selection from another instant must never replace the requested bytes.
export function visitBoundArchive(file, expected, visit) {
  if (typeof expected !== 'string' || !expected || typeof visit !== 'function') throw new Error('全档版本或核验方法缺失');
  return !parseArchive(file, expected, visit).incomplete;
}

export function archiveSource(file) {
  return snapshot(archives, file, parseArchive);
}

// 认领只核当前卡和本批指定的编号，以及可能同属一轮的异号旧副本。
// 小档复用现有快照。大档逐行过一次，只留相关行；换角色、换卡或换档必须重选。
const judgmentWindows = new Map();
export function judgmentArchive(file, hot, requested = []) {
  const key = sourceVersion(file);
  if (!key) { judgmentWindows.delete(file); return null; }
  if (archives.get(file)?.key === key || statSync(file).size <= 8 * 1024 * 1024) {
    judgmentWindows.delete(file);
    return archiveSource(file);
  }
  const hotIds = new Set(hot.map(row => row?.id).filter(Boolean));
  const cold = new Set(requested.filter(id => id && !hotIds.has(id)));
  const ids = new Set([...hotIds, ...cold]);
  const times = new Set(hot.map(row => row?.createdAt).filter(Boolean));
  const scope = createHash('sha256').update(JSON.stringify([[...hotIds].sort(), [...cold].sort(), [...times].sort()])).digest('hex');
  const hit = judgmentWindows.get(file);
  if (hit?.key === key && hit.scope === scope) return hit;
  judgmentWindows.delete(file);
  let incomplete = false;
  // 仅在全档里的目标要先确定时间。异号同轮副本可能在它前面，不能漏过已经收起的一份。
  if (cold.size) {
    const lookup = parseArchive(file, sourceReadBinding(file, key), row => {
      if (cold.delete(row.id) && row.createdAt) times.add(row.createdAt);
    });
    incomplete = lookup.incomplete;
    if (sourceVersion(file) !== key) throw new Error('无法核对档案中的原件');
  }
  const rows = [];
  let bytes = 0;
  const read = parseArchive(file, sourceReadBinding(file, key), row => {
    if (!ids.has(row.id) && !times.has(row.createdAt)) return;
    // 同号或同一时间碰到异常多的副本时不能截到一半还说已核完。
    if (bytes > 24 * 1024 * 1024) return;
    bytes += Buffer.byteLength(JSON.stringify(row));
    if (bytes <= 24 * 1024 * 1024) rows.push(freezeReadRecord(row));
  });
  if (sourceVersion(file) !== key) throw new Error('认领核对期间档案有变');
  const selected = Object.freeze({ key, scope, rows: Object.freeze(rows), incomplete: incomplete || read.incomplete || bytes > 24 * 1024 * 1024 });
  judgmentWindows.set(file, selected);
  if (judgmentWindows.size > 4) judgmentWindows.delete(judgmentWindows.keys().next().value);
  return selected;
}

export function traceSource(file) {
  return snapshot(traces, file, parseTraces);
}

// 同一份不可修改的原件，按实际主权水位、读者和用途分开保留过闸结果。
// 水位改变整组失效。热卡和外部传入的可变材料不使用此缓存。
const selections = new WeakMap();
export function sourceVisibility(rows, gate, context) {
  const version = visibilityFingerprint(gate.state);
  let epoch = selections.get(rows);
  if (epoch?.version !== version) {
    const cacheable = Boolean(epoch);
    epoch = { version, scopes: new Map() };
    if (cacheable) selections.set(rows, epoch);
  }
  const key = JSON.stringify([context?.channel, context?.origin, promptReaderKey(context)]);
  const existing = epoch.scopes.get(key);
  if (existing) return existing;
  const mask = new Uint8Array(rows.length);
  for (let i = 0; i < rows.length; i++) if (gate.isVisible(rows[i], context)) mask[i] = 1;
  const selection = Object.freeze({ has: (index) => mask[index] === 1 });
  epoch.scopes.set(key, selection);
  if (epoch.scopes.size > 4) epoch.scopes.delete(epoch.scopes.keys().next().value);
  return selection;
}

/** 只核对派生材料时，未加载的文件逐行读过即放，不为它分配整份检索缓存。 */
export function visitHiddenSources(file, kind, gate, context, visit) {
  const key = sourceVersion(file);
  if (!key) return true;
  const loaded = (kind === 'archive' ? archives : traces).get(file);
  if (loaded?.key === key) {
    if (loaded.incomplete) return false;
    const visible = sourceVisibility(loaded.rows, gate, context);
    for (let i = 0; i < loaded.rows.length; i++) if (!visible.has(i)) visit(loaded.rows[i]);
  } else {
    for (const line of readMemoryLines(file, sourceReadBinding(file, key))) {
      if (line === null) return false;
      if (!line.trim()) continue;
      const row = JSON.parse(line);
      if (!row || typeof row !== 'object' || Array.isArray(row) || (kind === 'archive' && !row.id)) return false;
      if (!gate.isVisible(row, context)) visit(row);
    }
  }
  return key === sourceVersion(file);
}

const traceMaps = new WeakMap();
export function traceIndex(file) {
  const source = traceSource(file);
  if (!source) return new Map();
  if (traceMaps.has(source)) return traceMaps.get(source);
  const byId = new Map();
  for (const row of source.rows) if (row?.trace_id) {
    byId.set(row.trace_id, byId.has(row.trace_id) ? null : row);
  }
  traceMaps.set(source, byId);
  return byId;
}

// 只缓存不可变快照的行号，不缓存上一轮的放行结果。同号不唯一时不能靠读到的顺序决定来处。
const referencePositions = new WeakMap();
function locate(source, key, id) {
  if (!source) return undefined;
  let positions = referencePositions.get(source);
  if (!positions) {
    positions = new Map();
    for (const [i, row] of source.rows.entries()) {
      const value = row?.[key];
      if (value) positions.set(value, positions.has(value) ? -1 : i);
    }
    referencePositions.set(source, positions);
  }
  return positions.get(id);
}

// 旧段只建立临时视图。索引依附已校验且不可变的原迹，不向外传递收件、账号、
// 消息号或引用关系。隐私闸门在每次读取时另过，不能继承上一次的放行结果。
const layouts = new WeakMap();
function receiptLayouts(file, state) {
  const dir = path.dirname(file);
  const version = receiptVersion(state, dir);
  if (!version || path.basename(file) !== 'traces.jsonl') return;
  const source = traceSource(file);
  if (!source || source.incomplete) return;
  const cached = layouts.get(source.rows);
  if (cached?.version === version) return cached.index;
  const index = new Map();
  const unique = traceIndex(file);
  for (const [row, entry] of dialogueReceipts(dir, source.rows)) {
    if (unique.get(row.trace_id) !== row) continue;
    const turns = receiptAttribution(row, entry);
    if (!turns) continue;
    const view = traceTurnLayout({ ...row, payload: { ...row.payload, turns } });
    if (view.turnLayout?.length !== turns.length) continue;
    const times = turns.map(t => Date.parse(t.at));
    const excerpts = turns.map(t => Boolean(t.text_hash));
    for (const [i, clipped] of excerpts.entries()) if (clipped) view.turnLayout[i].excerpt = true;
    const key = computeTextHash(JSON.stringify([memoryReferenceKey(row), times, view.turnLayout, excerpts]));
    view.fromReceipts = true;
    if (times.some((value, i) => i && value === times[i - 1])) view.receiptTies = true;
    index.set(row.trace_id, { row, ...freezeReadRecord({ view, times, key }) });
  }
  if (receiptVersion(state, dir) !== version || traceSource(file) !== source) return;
  layouts.set(source.rows, { version, index });
  return index;
}

// 每次同步搜索创建一个读者。原生结构一旦存在，即便损坏也不可从别处替换。
// 这里的时间与校验键只供同一次查询使用，输出只带 view。
export function turnReader(file, gate, context) {
  return makeTurnReader(gate, context, file && (() => receiptLayouts(file, gate.state)));
}

// 同一次同步查找内，命中一万段也只在首尾核两次磁盘版本。每段仍独立过闸。
// 不把临时读者留给下一次请求。变化期间得到的页不交付。
export function readTurnBatch(file, gate, context, collect) {
  let active = true, index;
  const read = makeTurnReader(gate, context, file && (() => {
    if (!active) return;
    if (index === undefined) index = receiptLayouts(file, gate.state) ?? null;
    return index;
  }));
  try {
    const result = collect(read);
    if (index && index !== receiptLayouts(file, gate.state)) throw Error('核对旧段位置期间，原件或权限发生变化');
    return result;
  } finally {
    active = false;
    index = null;
  }
}

function makeTurnReader(gate, context, resolve) {
  return r => {
    const native = () => ({ view: traceTurnLayout(r) });
    if (!resolve || r?.provenance?.source_type !== 'first_hand_dialogue' || r.payload?.turns !== undefined ||
        r.epistemic_degraded || r.epistemic?.claim_level !== 'observed_utterance' || !gate.isVisible(r, context)) return native();
    let hit;
    try { hit = resolve()?.get(r.trace_id); }
    catch { return native(); }
    if (!hit || !gate.isVisible(hit.row, context) || (r !== hit.row &&
        (r.content_hash !== computeTraceHash(r) || memoryReferenceKey(r) !== memoryReferenceKey(hit.row)))) return native();
    return { view: hit.view, times: hit.times, key: hit.key };
  };
}

// 只核一段私聊的结构和来路。调用方先核对可见范围与绑定的版本，临时表不传给读者。
const localMessageId = s => typeof s === 'string' && /^-?[1-9]\d{0,15}$/.test(s) && Number.isSafeInteger(Number(s));

export function dialogueProof(r, layout) {
  const present = value => typeof value === 'string' && value.trim().length > 0;
  if (!layout?.length || !Array.isArray(r.payload?.turns) || r.epistemic?.claim_level !== 'observed_utterance') return {};
  // 在已可见的私聊内，署名缺失不抹去核过的引用。不能靠会话键将旧外域升级为主人材料。
  const unresolved = layout.some(t => t.attribution === 'unknown' || t.attribution === 'conflict');
  if (unresolved ? r.privacy_domain !== 'shared_external' || r.payload.private_dialogue !== true
    : r.privacy_domain !== 'shared_with_owner' || r.payload.private_dialogue !== undefined) return {};
  const { turns, conversation_key: key, message_count: count, qq_scope: account } = r.payload;
  const refs = r.evidence_refs;
  if (!present(key) || !/^private:[^\s]+$/.test(key) || key !== r.provenance?.channel ||
      turns.length !== count || !Array.isArray(refs) || count !== refs.length || new Set(refs).size !== count ||
      r.event_span?.start_at !== turns[0].at || r.event_span?.end_at !== turns.at(-1).at ||
      computeTraceHash(r) !== r.content_hash) return {};
  const slots = new Map(), times = [];
  for (const [i, t] of turns.entries()) {
    if (!present(t.ref) || t.ref !== refs[i] || !present(t.speaker) || !present(t.text)) return {};
    const ms = typeof t.at === 'string' ? Date.parse(t.at) : NaN;
    if (!Number.isSafeInteger(ms) || new Date(ms).toISOString() !== t.at || (i && ms < times[i - 1])) return {};
    times.push(ms);
    if (localMessageId(t.message_id)) slots.set(t.message_id, slots.has(t.message_id) ? -1 : i);
  }
  // 旧档没有核过账号，可以读同段的发言先后，不能用碰巧相同的编号连边。
  const scoped = Boolean(account && account === accountScopeOf(r));
  const canonical = turns.every(t => t.message_id === undefined || localMessageId(t.message_id));
  return { slots, times, scoped, canonical };
}

// 只做当轮展示比较。登录、会话、发言侧、消息号、时间和原话都要相同。
// 不产生读权，不写入检索结果，也不据此给两个历史来源连边。
function ownerTurnKey(account, key, at, id, text, stamp, original) {
  if (!account || typeof key !== 'string' || !/^private:[1-9]\d*$/.test(key) ||
      !localMessageId(id) || typeof text !== 'string' || !text || !text.isWellFormed() ||
      typeof at !== 'string' || !Number.isSafeInteger(Date.parse(at)) || new Date(at).toISOString() !== at ||
      (original !== undefined && original !== stamp) || stamp !== computeTextHash(text)) return null;
  return createHash('sha256').update(JSON.stringify(['qq-owner-turn-v1', account, key, id, at, text])).digest('hex');
}

// 同卡的后一句仍然只表示同一份收件。捎带它的卡只有在另一处也显示了
// 这两个相邻的完整栏位时才折叠。缺署名不推定为本人，发送入口与补发标记必须相同。
function pairKey(owner, ref, at, text, stamp = ref.text_hash) {
  const { qq_send: send } = storedSendFields(ref, true);
  if (!owner || typeof at !== 'string' || send === null || !localMessageId(ref.message_id) || !text || typeof text !== 'string' ||
      !text.isWellFormed() || ref.truncated || !Number.isSafeInteger(Date.parse(at)) ||
      new Date(at).toISOString() !== at || stamp !== computeTextHash(text) ||
      (ref.original_text_hash !== undefined && ref.original_text_hash !== stamp)) return null;
  return createHash('sha256').update(JSON.stringify(['qq-pair-v1', owner, ref.message_id, at, text,
    send?.via, send?.replayed])).digest('hex');
}

export function cardOwnerTurn(row) {
  if (!row || row.source !== 'qq-owner' || row.platform !== 'qq' || row.private !== true || row.isSelf !== false ||
      row.isOwner === false || row.mergedFrom?.length || row.sensitive || row.manual ||
      !Array.isArray(row.messageRefs) || row.messageRefs.length !== (row.botReply ? 2 : 1)) return null;
  const ref = row.messageRefs[0], scope = accountScopeOf(row);
  if (!scope || ref?.qq_scope !== scope || [row.qq_scope, ref.qqScope].some(k => k !== undefined && k !== scope) ||
      (row.conversation_key !== undefined && row.conversation_key !== row.conversationKey)) return null;
  if (ref.truncated || Object.hasOwn(ref, 'qq_send')) return null;
  const owner = ownerTurnKey(scope, row.conversationKey, row.createdAt, ref.message_id, row.text, ref.text_hash, ref.original_text_hash);
  if (!owner || !row.botReply) return owner;
  const reply = row.messageRefs[1];
  if (!reply || reply.message_id === ref.message_id || reply.qq_scope !== scope ||
      (reply.qqScope !== undefined && reply.qqScope !== scope) || !/^[a-f0-9]{20}$/.test(reply.inbox_key) ||
      qqReplyOrderUnknown(row)) return null;
  return pairKey(owner, reply, row.botReplyAt, row.botReply);
}

// 一段可能有好几次同文来信。只有完整、逐句核对过的原迹能说明显示了哪些收件。
export function traceOwnerTurns(row, shown) {
  const p = row?.payload;
  if (!p || row.epistemic_degraded || row.privacy_domain !== 'shared_with_owner' ||
      shown.excerpt || shown.fromReceipts || shown.epistemic_degraded || shown.trace_id !== row.trace_id ||
      shown.text !== p.text || !shown.turnLayout?.length || shown.turnLayout.length !== p.turns?.length ||
      [p.qqScope, row.qqScope, row.qq_scope].some(tag => tag !== undefined && tag !== p.qq_scope)) return null;
  const { turnLayout } = traceTurnLayout(row);
  if (!turnLayout?.length || turnLayout.some((part, i) => {
    const other = shown.turnLayout[i];
    return !other || other.prefix !== part.prefix || other.length !== part.length || other.self !== part.self;
  })) return null;
  const { canonical, scoped, slots } = dialogueProof(row, turnLayout);
  if (!canonical || !scoped) return null;
  const keys = p.turns.map((turn, i) => {
    if (turn.attribution !== 'owner' || turn.is_self !== false || slots.get(turn.message_id) !== i ||
        turn.truncated || Object.hasOwn(turn, 'qq_send') || shown.turnLayout[i].excerpt || shown.turnLayout[i].self !== false) return null;
    return ownerTurnKey(p.qq_scope, p.conversation_key, turn.at, turn.message_id, turn.text,
      turn.text_hash ?? computeTextHash(turn.text), turn.original_text_hash);
  });
  for (let i = 1; i < keys.length; i++) {
    const before = p.turns[i - 1], next = p.turns[i];
    if (!keys[i - 1] || before.attribution !== 'owner' || next.attribution !== 'self' ||
        next.is_self !== true || shown.turnLayout[i].excerpt || slots.get(next.message_id) !== i ||
        next.at <= before.at || next.reply_to_message_ids !== undefined || next.reply_incomplete !== undefined ||
        (next.reply_to_message_id !== undefined && next.reply_to_message_id !== before.message_id)) continue;
    const pair = pairKey(keys[i - 1], next, next.at, next.text, next.text_hash ?? computeTextHash(next.text));
    if (pair) keys[i - 1] = keys[i] = pair;
  }
  return keys.some(Boolean) ? keys : null;
}

// 新指针锚定的是当时那份资料。评分、清晰度与入档动作本身不改变出处。
// 只把摘要交给派生记录，不把原句、平台号、会话或账号复制过去。
export function memoryReferenceKey(row) {
  if (!row?.trace_id || !row.content_hash) return null;
  const raw = row.legacy_raw;
  return computeTraceHash({
    payload: {
      id: row.trace_id, hash: row.content_hash,
      at: raw ? raw.createdAt ?? raw.at ?? raw.created_at ?? null : row.created_at,
      domain: row.privacy_domain, legacy: !!raw,
    },
    provenance: raw ? {
      conversation: raw.conversationKey ?? raw.conversation_key, scope: accountScopeOf(raw),
      sender: !!raw.isSelf, owner: !!raw.isOwner, speaker: raw.speaker ?? '', message: raw.messageId ?? raw.message_id,
      refs: raw.messageRefs ?? raw.message_refs ?? [], original: raw.original_text_hash,
      source: raw.sourceId ?? raw.source_id ?? '', merged: raw.mergedFrom ?? [], platform: raw.platform ?? '',
      reply: raw.botReply || '', replyAt: raw.botReplyAt || '',
    } : row.provenance,
  });
}

// 只比较已过闸的原件实际保存的标记，不凭措辞、回答次序或名称推断共同来路。
function messageMarks(row) {
  const raw = row.legacy?.mapped ? row.legacy_raw : null;
  const box = raw ?? row.payload;
  const scope = accountScopeOf(box);
  const thread = raw ? raw.conversationKey ?? raw.conversation_key : box?.conversation_key;
  if (!scope || row.privacy_domain !== 'shared_with_owner' || typeof thread !== 'string' || !/^private:[^\s]+$/.test(thread)
    || (box.qqScope !== undefined && box.qq_scope !== undefined && box.qqScope !== box.qq_scope)) return null;
  if (raw) {
    if ((raw.platform && raw.platform !== 'qq') || (raw.conversation_key !== undefined && raw.conversation_key !== thread)
        || !Array.isArray(raw.messageRefs)) return null;
  } else {
    const proof = dialogueProof(row, traceTurnLayout(row).turnLayout);
    if (!proof.scoped || !proof.canonical) return null;
  }
  const byId = new Map();
  for (const item of raw ? raw.messageRefs : box.turns) {
    const id = item?.message_id;
    if (!localMessageId(id) || byId.has(id)) return null;
    if (raw && (item.qq_scope !== scope || (item.qqScope !== undefined && item.qqScope !== scope))) return null;
    const hash = !raw && item.text_hash === undefined ? computeTextHash(item.text) : item.text_hash;
    const original = item.original_text_hash;
    if (!validTextHash(hash) || (original !== undefined && !validTextHash(original))) return null;
    byId.set(id, [hash, original ?? ''].join('|'));
  }
  return { scope, thread, byId };
}

export function sourceRelation(a, b) {
  if (!a || !b) return 'unbound';
  if (a.trace_id === b.trace_id) return memoryReferenceKey(a) === memoryReferenceKey(b) ? 'same_record' : 'same_id';
  const left = messageMarks(a), right = messageMarks(b);
  let overlap = false, conflict = false;
  if (left && right && left.scope === right.scope && left.thread === right.thread) {
    for (const [id, digest] of left.byId) {
      if (!right.byId.has(id)) continue;
      if (digest === right.byId.get(id)) overlap = true;
      else conflict = true;
    }
  }
  if (conflict) return overlap ? 'mixed_marker' : 'check_marker';
  return overlap ? 'shared_marker' : 'different_records';
}

// 调用方只在内存中核本次来源。这个底层读者与 archiveSource 一样，
// 返回尚未经过读权选择的原件；不能直接拿来展示。
export function referenceCardSource(dir) {
  const file = path.join(dir, 'memory-card.json');
  const stamp = sourceVersion(file, { digest: true });
  if (!stamp) return null;
  const card = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readVersionedFile(file, stamp)));
  if (!Array.isArray(card?.records) || sourceVersion(file, { digest: true }) !== stamp) throw Error('热卡无法核对');
  return { rows: card.records, stamp };
}

export function memoryReferenceReader(dir, gate, context, {
  tracesPath = path.join(dir, 'traces.jsonl'), archivePath = path.join(dir, 'memory-card-full.jsonl'),
} = {}) {
  let traces, archive, hot, loaded = false;
  function load() {
    traces = tracesPath ? traceSource(tracesPath) : null;
    archive = archivePath ? archiveSource(archivePath) : null;
    hot = referenceCardSource(dir);
    loaded = true;
  }
  return (id, { key, view } = {}) => {
    if (!id || gate.state?.warnings?.length || (view !== undefined && !['card', 'archive'].includes(view))) return null;
    try {
      if (!loaded) load();
      if (traces?.incomplete || archive?.incomplete) return null;
      const a = locate(traces, 'trace_id', id), b = locate(archive, 'id', id), c = locate(hot, 'id', id);
      if ([a, b, c].includes(-1) || (a !== undefined && (b !== undefined || c !== undefined))) return null;
      const choices = [];
      if (a !== undefined) choices.push(['trace', traces.rows[a]]);
      if (b !== undefined) choices.push(['archive', mapLegacyArchiveRecord(archive.rows[b])]);
      if (c !== undefined) choices.push(['card', mapLegacyArchiveRecord(hot.rows[c])]);
      if (!choices.length || choices.some(([, row]) => row.epistemic_degraded || !gate.isVisible(row, context))) return null;
      // 同号长短、回复、来处或逐句依据不同，不能默认先取热卡或档案。
      if (choices.length > 1 && !key && !view && memoryReferenceKey(choices[0][1]) !== memoryReferenceKey(choices[1][1])) return null;
      return choices.find(([kind, row]) => (!view || view === kind) && (!key || memoryReferenceKey(row) === key))?.[1] ?? null;
    } catch { return null; }
  };
}
