// 桥接和桌宠在不同进程。写收件箱、核对月归档与覆盖上一份轮转件共用一把进程锁。
// 只在本模块处理字节和行，不输出正文，不在 SQLite 里保存任何消息。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { crc32 } from 'node:zlib';
import { sliceHead } from './safe-text.js';
import { attributionName, contentVersion, computeTextHash, computeTraceHash, dialogueRef, readMemoryLines, sourceReadBinding, sourceVersion } from './memory-trace.js';
import { accountKey, accountScopeOf } from './qq-account-scope.js';
import { assertNoCoTKeys, receivedAuthor, inboxPrivate, inboxSendFields, INBOX_ARCHIVE_DIR, rawOnlyMessage } from './memory-tape-fields.js';

const issue = code => Object.assign(new Error('收件箱校验失败，保留现有文件。'), { code });
const requireFile = file => {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw issue('INBOX_INVALID');
  return stat;
};

// 恢复会移动整棵目录。旧目标暂时缺席时不能把新建的同名目录当作原角色。
// 只在标准角色布局检查已有的两种事务标记；不删锁，不猜旧事务是否完成。
function requireWritableInbox(dir) {
  const memory = path.resolve(dir);
  const characters = path.dirname(path.dirname(memory));
  if (path.basename(memory).toLowerCase() !== 'memory' || path.basename(characters).toLowerCase() !== 'characters') return;
  for (const base of [path.join(path.dirname(characters), '.vessel-restore'), path.join(characters, '.vessel-soul-import')]) {
    for (const ext of ['.lock', '.json']) if (fs.lstatSync(base + ext, { throwIfNoEntry: false })) throw issue('INBOX_RESTORE');
  }
}

// 只在同步回调内持锁。真删的读取、筛选和替换必须属于同一临界区。
export function withInboxWriteLock(dir, action) {
  const parent = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (parent && !parent.isDirectory()) throw issue('INBOX_INVALID');
  requireWritableInbox(dir);
  if (!parent) fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, '.inbox-writer.sqlite');
  const before = requireFile(file);
  if (before && before.nlink !== 1) throw issue('INBOX_INVALID');
  return locked(file, () => {
    requireWritableInbox(dir);
    const now = requireFile(file);
    if (now?.nlink !== 1 || (before && (before.dev !== now.dev || before.ino !== now.ino))) throw issue('INBOX_CHANGED');
    return action();
  });
}

// 恢复端已持有发布锁，等先入场的写者离开，再核对目标清单。不为旧角色创建锁文件。
export function waitForInboxWriter(dir) {
  const file = path.join(dir, '.inbox-writer.sqlite');
  const before = requireFile(file);
  if (!before) return;
  if (before.nlink !== 1) throw issue('INBOX_INVALID');
  locked(file, () => {});
}

function locked(file, action) {
  const DatabaseSync = process.getBuiltinModule?.('node:sqlite')?.DatabaseSync;
  if (!DatabaseSync) throw issue('INBOX_LOCK');
  const db = new DatabaseSync(file);
  try {
    // 进程退出时操作系统释放锁，不按文件年龄猜测另一个写者是否仍在工作。
    // 默认 busy 退避会一路睡到约百毫秒，另一个进程可在间隔内连续重抢。
    // 在相同的总等待上限内多次短等，只对尚未进入写区的 SQLITE_BUSY 重试。
    db.exec('PRAGMA busy_timeout=6');
    const until = performance.now() + 2500;
    for (;;) {
      try { db.exec('BEGIN IMMEDIATE'); break; }
      catch (error) {
        if (error?.errcode !== 5 || performance.now() >= until) throw error;
      }
    }
    return action();
  } finally { db.close(); }
}

function readAt(file, start, bytes) {
  const owns = typeof file !== 'number';
  const fd = owns ? fs.openSync(file, 'r') : file;
  try {
    const out = Buffer.allocUnsafe(bytes);
    let pos = 0;
    while (pos < bytes) {
      const n = fs.readSync(fd, out, pos, bytes - pos, start + pos);
      if (!n) throw issue('INBOX_CHANGED');
      pos += n;
    }
    return out;
  } finally { if (owns) fs.closeSync(fd); }
}

// 旧末行不完整时只补分隔符。未决标记沿用真删和恢复已经识别、日备不携带的临时件名。
// 只保留本次操作的文件身份、边界和摘要。进程中断后不能仅凭一段相同前缀截掉旧字节。
const pendingAppend = file => file + '.0.0.tmp';
const endOfPrefix = (fd, size) => readAt(fd, Math.max(0, size - 4096), Math.min(size, 4096));

function appendChecked(file, body, current) {
  const open = typeof file === 'number';
  const start = open ? fs.fstatSync(file).size : requireFile(file)?.size ?? 0;
  const tail = open ? endOfPrefix(file, start) : start && readAt(file, start - 1, 1);
  const bytes = Buffer.from((start && tail.at(-1) !== 10 ? '\n' : '') + body + '\n');
  const append = () => {
    fs.appendFileSync(file, bytes, { mode: 0o600, flush: !open });
    if (!readAt(file, start, bytes.length).equals(bytes)) throw issue('INBOX_CHANGED');
  };
  // 月档写的是独占副本，发布前已有整卷校验。只有正式活动件是原位追加。
  if (!open) return append();
  const fd = file, mark = pendingAppend(current);
  const info = fs.fstatSync(fd, { bigint: true });
  if (info.nlink !== 1n || !sameFile(fd, current)) throw issue('INBOX_CHANGED');
  const plan = { v: 1, dev: String(info.dev), ino: String(info.ino), start,
    prior: crypto.hash('sha256', tail), length: bytes.length, digest: crypto.hash('sha256', bytes) };
  const stamp = Buffer.from(JSON.stringify({ ...plan, seal: crypto.hash('sha256', JSON.stringify(plan)) }));
  const owner = fs.openSync(mark, 'wx+', 0o600);
  const owned = () => sameFile(owner, mark) && fs.fstatSync(owner).nlink === 1;
  const unchanged = (ref, n) => {
    const now = fs.fstatSync(ref, { bigint: true });
    return now.dev === info.dev && now.ino === info.ino && now.nlink === 1n && now.size === BigInt(start + n)
      && endOfPrefix(ref, start).equals(tail) && sameFile(ref, current);
  };
  // 上面的按位置读取不推进文件游标。仅靠相同前缀无法排除另一只句柄追加了同样的字节。
  const atEnd = () => fs.readSync(fd, Buffer.allocUnsafe(1), 0, 1, null) === 0;
  const verified = () => owned() && fs.fstatSync(owner).size === stamp.length &&
    readAt(owner, 0, stamp.length).equals(stamp);
  let clear = false, writing = false, completeBytes = 0;
  try {
    fs.writeFileSync(owner, stamp);
    fs.fdatasyncSync(owner);
    if (!verified() || !unchanged(fd, 0)) throw issue('INBOX_CHANGED');
    writing = true;
    try {
      append();
      if (!unchanged(fd, bytes.length) || !atEnd()) throw issue('INBOX_CHANGED');
      completeBytes = bytes.length;
      clear = true;
    } catch (error) {
      // 只处理仍持同一把锁、同一次调用中实际看到的短写。完整行即使报错也不撤回。
      // Windows 的 O_APPEND 句柄不允许截短，另开 r+ 后同时核对两只句柄和原路径。
      const n = fs.fstatSync(fd).size - start;
      const matches = ref => unchanged(ref, n) && readAt(ref, start, n).equals(bytes.subarray(0, n));
      if (n >= 0 && n <= bytes.length && verified() && matches(fd) && (!n || atEnd())) {
        // 仅缺末尾 LF 时，原句已能被读者和日备完整读出，留给下一条补分隔符。
        const complete = n >= bytes.length - 1;
        if (n > 0 && !complete) {
          const repair = fs.openSync(current, 'r+');
          try {
            if (!matches(repair) || !verified() || !matches(fd) || !atEnd()) throw issue('INBOX_CHANGED');
            fs.ftruncateSync(repair, start);
            fs.fsyncSync(repair);
          } finally { fs.closeSync(repair); }
        }
        clear = unchanged(fd, complete ? n : 0);
        if (clear && complete) completeBytes = n;
      }
      throw error;
    }
  } finally {
    try {
      if (completeBytes) {
        // 先刷新已成句的字节，再撤下未决标记。失败时保留原件和标记，不重试截短。
        // 锁外仍要刷新同一句柄，成功回执的原有约定不变。
        fs.fdatasyncSync(fd);
        if (!unchanged(fd, completeBytes) || !atEnd() ||
            !readAt(fd, start, completeBytes).equals(bytes.subarray(0, completeBytes))) throw issue('INBOX_CHANGED');
      }
      if (clear || !writing) {
        const length = fs.fstatSync(owner).size;
        // 写标记本身也会遇到磁盘满。只清除此句柄完整写出或尚未写完的本次标记。
        if (!owned() || length > stamp.length || (writing && length !== stamp.length) ||
            !readAt(owner, 0, length).equals(stamp.subarray(0, length))) throw issue('INBOX_CHANGED');
        fs.unlinkSync(mark);
      }
    } finally { fs.closeSync(owner); }
  }
}

function monthOf(record, checkedDay, times) {
  // Date.parse 会自动把 11 月 31 日归到 12 月。缺时区也无法稳定定位，保留原件等待核对。
  const date = typeof record?.at === 'string' &&
    /^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.exec(record.at);
  if (!date) throw issue('INBOX_INVALID');
  // Only the written calendar day repeats. Check the time, offset and
  // resulting local year/month for every record, including same-day rows.
  if (date[1] !== checkedDay) {
    const calendar = new Date(date[1] + 'T00:00:00Z');
    if (!Number.isFinite(calendar.getTime()) || calendar.toISOString().slice(0, 10) !== date[1]) throw issue('INBOX_INVALID');
  }
  const d = new Date(record.at);
  if (!Number.isFinite(d.getTime()) || d.getFullYear() < 1000 || d.getFullYear() > 9999) throw issue('INBOX_INVALID');
  if (times) times.push(d.getTime());
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}

function snapshot(file, expected, parsed = false) {
  if (!requireFile(file)) {
    if (expected) throw issue('INBOX_CHANGED');
    return { file, key: '', lines: [] };
  }
  const bytes = fs.readFileSync(file);
  const key = crypto.hash('sha256', bytes);
  if (expected !== undefined && contentVersion(bytes.length, key) !== expected) throw issue('INBOX_CHANGED');
  return { file, key, lines: checkedRows(bytes, parsed) };
}

function checkedRows(bytes, parsed, omit, physical, times) {
  let n = 0, checkedDay, index = -1;
  const lines = [];
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    for (const raw of text.split(/\r?\n/)) {
      index++;
      const line = raw.trim();
      if (!line || omit?.has(n++)) continue;
      if (physical) physical.push(index);
      const event = JSON.parse(line);
      const month = monthOf(event, checkedDay, times);
      checkedDay = event.at.slice(0, 10);
      assertNoCoTKeys(event, 'memory-inbox');
      lines.push(parsed ? { event, month } : { line, month });
    }
  } catch { throw issue('INBOX_INVALID'); }
  return lines;
}

function verifyUnchanged({ file, key }) {
  const current = requireFile(file) ? crypto.hash('sha256', fs.readFileSync(file)) : '';
  if (current !== key) throw issue('INBOX_CHANGED');
}

function tally(lines) {
  const counts = new Map();
  for (const { line } of lines) counts.set(line, (counts.get(line) ?? 0) + 1);
  return counts;
}

// 同一份文件中确实出现两遍，原样保留两遍。月档、轮转件和重试互有重叠，取各自出现次数的最大值。
function additions(existing, groups) {
  const counts = tally(existing);
  const fresh = [];
  for (const batch of groups) {
    const want = new Map();
    for (const line of batch) {
      const n = (want.get(line) ?? 0) + 1;
      want.set(line, n);
      if (n <= (counts.get(line) ?? 0)) continue;
      counts.set(line, n);
      fresh.push(line);
    }
  }
  return fresh;
}

// 正式月档不能暴露半行。只在同目录的独立副本上追加并刷新，重启时仍按原来源复核。
// 临时件不是收件来源，不能凭文件名或时间重放它。
function publishMonth(original, fresh) {
  const file = original.file;
  const next = file + '.' + crypto.randomUUID() + '.tmp';
  if (original.key) fs.copyFileSync(file, next, fs.constants.COPYFILE_EXCL);
  else fs.writeFileSync(next, '', { flag: 'wx', mode: 0o600 });
  try {
    if (original.key) verifyUnchanged({ file: next, key: original.key });
    appendChecked(next, fresh.join('\n'));
    verifyUnchanged(original);
    fs.renameSync(next, file);
  } catch (error) {
    try { fs.unlinkSync(next); } catch {}
    throw error;
  }
}

function archive(sources, dir) {
  const byMonth = new Map();
  for (const [i, source] of sources.entries()) {
    for (const { month, line } of source.lines) {
      if (!byMonth.has(month)) byMonth.set(month, sources.map(() => []));
      byMonth.get(month)[i].push(line);
    }
  }
  if (!byMonth.size) return { archived: 0, months: [] };
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.lstatSync(dir).isDirectory()) throw issue('INBOX_INVALID');
  // 两个源、涉及的各月先全部验证，不能把损坏的日期塞进当前月。
  const targets = [...byMonth.keys()].sort().map(month => {
    const original = snapshot(path.join(dir, month + '.jsonl'));
    if (original.lines.some(row => row.month !== month)) throw issue('INBOX_INVALID');
    return { original, month, fresh: additions(original.lines, byMonth.get(month)) };
  });
  let archived = 0;
  const months = [];
  for (const { original, month, fresh } of targets) {
    if (!fresh.length) continue;
    publishMonth(original, fresh);
    archived += fresh.length;
    months.push(month);
  }
  // 已有相同行也得复核。短写、串行化异常或外部改动时不动轮转件。
  for (const { original, month, fresh } of targets) {
    const after = snapshot(original.file).lines;
    const n = original.lines.length;
    if (after.length !== n + fresh.length ||
        original.lines.some((row, i) => after[i].line !== row.line) ||
        fresh.some((line, i) => after[n + i].line !== line) || additions(after, byMonth.get(month)).length) {
      throw issue('INBOX_CHANGED');
    }
  }
  for (const source of sources) verifyUnchanged(source);
  return { archived, months };
}

export function archiveInboxFileByMonth(filePath, archiveDir) {
  if (!filePath || !requireFile(filePath)) return { archived: 0, months: [] };
  return withInboxWriteLock(path.dirname(archiveDir), () => {
    if (fs.lstatSync(pendingAppend(filePath), { throwIfNoEntry: false })) throw issue('INBOX_TEMP');
    return archive([snapshot(filePath)], archiveDir);
  });
}

const warned = new Set();
function deferred(callback, code) {
  if (callback) {
    try { callback(code); } catch {}
  } else if (!warned.has(code)) {
    warned.add(code);
    console.warn('[memory-inbox] 月归档暂未完成，已保留原件。运行 node scripts/audit-memory-coverage.mjs --inbox --strict 核对。', code);
  }
}

function sameFile(fd, file) {
  const opened = fs.fstatSync(fd, { bigint: true });
  const info = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return info?.isFile() && info.dev === opened.dev && info.ino === opened.ino && info.ino !== 0n;
}

// 旧版在第 4000 单元截断并另存脱敏整句摘要。新写者未再裁剪时可按收到的字复算，
// 绝不从相同前缀猜同一封信，也不借重投改写旧原件。
function sameInboundBody(row, record) {
  if (row.text === record.text && row.original_text_hash === record.original_text_hash) return true;
  const fragment = record.truncationUnknown === true && record.original_text_hash === undefined &&
    typeof record.text === 'string' && record.text.length > 4000;
  return (record.letter_hash || fragment) && !row.letter_hash && typeof row.original_text_hash === 'string' &&
    row.text === sliceHead(record.text, 4000) + '…' && row.original_text_hash === computeTextHash(record.text);
}

// 仅实时私聊写者显式启用。同文、同秒、同号都不能单独证明重复。
function sameInbound(row, record) {
  if (row?.platform !== 'qq' || row.kind !== 'private' || row.private !== true || row.isSelf !== false ||
      row.senderId !== record.senderId || row.conversationKey !== record.conversationKey ||
      row.qqScope !== record.qqScope || row.messageId !== record.messageId ||
      row.platformTimeSec !== record.platformTimeSec) return false;
  // 旧分类只看标签，可能把手打的 [图片] 当附件，也会把文件名较长的附件算成文字。
  // 仅兼容旧行可解释的差异，其余正文、原段类别、附件、引用等仍须逐项一致。
  if (row.eventKind !== record.eventKind) {
    if (row.segmentEnds !== undefined) return false;
    const label = row.eventKind === 'media_only' && record.eventKind === undefined &&
      /^(?:\[(?:图片|表情|转发消息|拍一拍|语音|动画表情|商城表情|视频|文件)(?:[^\]\n]{0,40})?\]\s*)+$/u.test(row.text);
    const attachment = row.eventKind === undefined && record.eventKind === 'media_only' &&
      Array.isArray(row.segmentOrder) && !row.segmentOrderIncomplete;
    if (!label && !attachment) return false;
  }
  return sameInboundBody(row, record) &&
      (row.segmentOrder === undefined || (JSON.stringify(row.segmentOrder) === JSON.stringify(record.segmentOrder) &&
        row.segmentOrderIncomplete === record.segmentOrderIncomplete)) &&
      (row.segmentEnds === undefined || JSON.stringify(row.segmentEnds) === JSON.stringify(record.segmentEnds)) &&
      row.replyToMessageId === record.replyToMessageId && row.replyIncomplete === record.replyIncomplete &&
      JSON.stringify(row.replyToMessageIds) === JSON.stringify(record.replyToMessageIds) &&
      JSON.stringify(row.media) === JSON.stringify(record.media);
}

// 首次写入可能已经刷新正文，但最后一次 fsync 未得到确认。命中的活动卷和上一卷
// 在锁内用同一个可刷新的文件重核行边界。其余卷不要求写权限，月档发布时已整卷刷新。
function confirmReplay(file, reader, size, offset, bytes) {
  const fd = fs.openSync(file, 'r+');
  try {
    const origin = fs.fstatSync(reader, { bigint: true });
    const verify = () => {
      const now = fs.fstatSync(fd, { bigint: true });
      if (!sameFile(fd, file) || now.dev !== origin.dev || now.ino !== origin.ino || now.nlink !== 1n ||
          now.size !== BigInt(size) || (offset && readAt(fd, offset - 1, 1)[0] !== 10) ||
          !readAt(fd, offset, bytes.length).equals(bytes)) throw issue('INBOX_CHANGED');
    };
    verify();
    fs.fsyncSync(fd);
    verify();
  } finally { fs.closeSync(fd); }
}

// 分块只定位规范写入的编号，正文始终按原行严格解码，不能在块边界切断原件。
function exactInboundReplay(file, record, build, binding, confirm) {
  const size = requireFile(file)?.size ?? 0;
  if (!size) return false;
  const prefix = '"messageId":"', needle = '"messageId":' + JSON.stringify(record.messageId);
  const hash = typeof binding === 'string' && crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    let found = false, carry = [];
    for (let pos = 0; pos < size;) {
      const part = readAt(fd, pos, Math.min(1024 * 1024, size - pos));
      pos += part.length;
      if (hash) hash.update(part);
      const end = pos === size ? part.length : part.lastIndexOf(10) + 1;
      if (!end) {
        if (carry.length >= 8) throw issue('INBOX_INVALID');
        carry.push(part);
        continue;
      }
      const head = part.subarray(0, end);
      const bytes = carry.length ? Buffer.concat([...carry, head]) : head;
      carry = end === part.length ? [] : [part.subarray(end)];
      if (!build && (found || !bytes.includes(needle))) continue;
      // Latin-1 只用于保持字节偏移，不参与语义比较。
      const raw = bytes.toString('latin1');
      if (build) {
        // 只用所有原件的平台秒上界排除更晚的来信。转义字段名不作此推断。
        if (raw.includes('\\u')) build.latest = Infinity;
        const times = /"platformTimeSec"\s*:\s*([\d.eE+-]+)/g;
        for (let m; (m = times.exec(raw));) build.latest = Math.max(build.latest, Number(m[1]));
        for (let p = raw.indexOf(prefix); p >= 0; p = raw.indexOf(prefix, p + 1)) {
          const start = p + prefix.length;
          const stop = raw.indexOf('"', start);
          if (stop > start && stop - start <= 17) mayContain(build.bits, raw.slice(start, stop), true);
        }
      }
      for (let p = raw.indexOf(needle); !found && p >= 0; p = raw.indexOf(needle, p + 1)) {
        const from = raw.lastIndexOf('\n', p) + 1, to = raw.indexOf('\n', p);
        const line = bytes.subarray(from, to < 0 ? bytes.length : to);
        let row;
        try { row = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line)); }
        catch { continue; }
        found = sameInbound(row, record);
        if (found && confirm) {
          const start = pos - part.length + end - bytes.length + from;
          confirm(file, fd, size, start, bytes.subarray(from, to < 0 ? bytes.length : to + 1));
        }
      }
    }
    if (!sameFile(fd, file) || (hash && contentVersion(size, hash.digest('hex')) !== binding)) throw issue('INBOX_CHANGED');
    return found;
  } finally { fs.closeSync(fd); }
}

// 仅为短时间连续入站排除不可能的月档。整批共用至多 8 MiB 位图，无正文、编号或位置。
// 位碰撞只会多读，不能代替原件。位图两分钟释放，仅留版本摘要和一个上界，不写盘。
let batch;
function mayContain(bits, id, add = false) {
  const h = crc32(id);
  const i = h & (bits.length - 1);
  const mask = (1 << (h >>> 29)) | (1 << ((h >>> 26) & 7));
  if (add) bits[i] |= mask;
  return (bits[i] & mask) === mask;
}
function archiveView(paths) {
  const before = inboxMonthFiles(paths).map(file => [file, sourceVersion(file)]);
  return { before, version: crypto.hash('sha256', JSON.stringify(before)) };
}

function archivedReplay(paths, record, priorCheck) {
  const { before, version } = archiveView(paths);
  if (!before.length) return { version, found: false };
  if (priorCheck?.version === version) return priorCheck;
  const prior = batch?.version === version ? batch : null;
  if (prior && (record.platformTimeSec > prior.latest ||
      (prior.bits && typeof record.messageId === 'string' && !mayContain(prior.bits, record.messageId)))) return { version, found: false };
  const build = prior?.bits ? null : { bits: Buffer.alloc(8 * 1024 * 1024), latest: 0 };
  let found = false;
  for (const [file, key] of before) {
    if (!key) throw issue('INBOX_CHANGED');
    if (exactInboundReplay(file, record, build, sourceReadBinding(file, key))) found = true;
  }
  if (archiveView(paths).version !== version) throw issue('INBOX_CHANGED');
  if (build) {
    clearTimeout(batch?.timer);
    batch = { version, ...build, timer: setTimeout(() => { batch.bits = null; }, 120000).unref() };
  }
  return { version, found };
}

export function appendInboxRecord(paths, record, { maxBytes, onArchiveDeferred, checkReplay = false }) {
  assertNoCoTKeys(record, 'memory-inbox');
  monthOf(record);
  const body = JSON.stringify(record);
  const current = paths.inbox;
  const strict = checkReplay && record.platform === 'qq' && record.kind === 'private' && record.private === true && record.isSelf === false &&
    record.qqScope && record.conversationKey === 'private:' + record.senderId &&
    /^-?[1-9]\d*$/.test(record.messageId) && Number.isSafeInteger(Number(record.messageId)) &&
    Number.isSafeInteger(record.platformTimeSec) && record.platformTimeSec > 0;
  // 月档首遍核对可能比进程锁的等待时间长。锁内重取完整来源版本，换件时重新核对。
  let notice, fd, checked, seenReplay = false;
  if (strict) {
    try { checked = archivedReplay(paths, record); } catch { /* 轮转中或读失败，进锁后再核。 */ }
  }
  try {
    const replay = withInboxWriteLock(paths.dir, () => {
      const pending = fs.lstatSync(pendingAppend(current), { throwIfNoEntry: false });
      const older = current + '.1';
      if (strict) {
        const confirm = (...args) => {
          seenReplay = true;
          if (pending) throw issue('INBOX_TEMP');
          confirmReplay(...args);
        };
        if (exactInboundReplay(current, record, null, null, confirm) ||
            exactInboundReplay(older, record, null, null, confirm) ||
            archivedReplay(paths, record, checked).found) {
          seenReplay = true;
          if (pending) throw issue('INBOX_TEMP');
          return true;
        }
      }
      if (pending) throw issue('INBOX_TEMP');
      if (requireFile(current)?.size > maxBytes) {
        try {
          const dir = paths.inboxArchiveDir || path.join(paths.dir, INBOX_ARCHIVE_DIR);
          archive([snapshot(older), snapshot(current)], dir);
          // 归档后直接原子替换。不能先删除上一份，重命名失败仍要保留两个源。
          fs.renameSync(current, older);
        } catch (error) {
          notice = ['INBOX_INVALID', 'INBOX_CHANGED'].includes(error?.code) ? error.code : 'INBOX_ARCHIVE';
        }
      }
      // 在 Windows 上，排队者手里的旧句柄会阻止其他进程替换上一份。拿到锁、处理完轮转再打开。
      // 外部进程未必守这把锁。按文件身份复核，遇到换名重开一次，两次都不符就不写。
      for (let attempt = 0; attempt < 2; attempt++) {
        const flags = requireFile(current) ? fs.constants.O_APPEND | fs.constants.O_RDWR : 'a+';
        try { fd = fs.openSync(current, flags, 0o600); }
        catch (error) {
          if (error?.code === 'ENOENT' && !attempt) continue;
          throw error;
        }
        if (sameFile(fd, current)) break;
        fs.closeSync(fd);
        fd = undefined;
      }
      if (fd === undefined) throw issue('INBOX_CHANGED');
      appendChecked(fd, body, current);
      if (!sameFile(fd, current)) throw issue('INBOX_CHANGED');
    });
    if (replay) return 'already_recorded';
    // 保持原句柄到刷新完成，哪怕文件已轮转。后继写者可以先排队写自己的行。
    // 月档仍在锁内刷新、复读，上一份轮转件只在此之后才能被替换。
    fs.fsyncSync(fd);
  } catch (error) {
    // 已经见过原件却未确认，桥接不能再把它当新答复。保留未决标记和旧错误契约。
    if (seenReplay) throw Object.assign(issue(error?.code === 'INBOX_TEMP' ? 'INBOX_TEMP' : 'INBOX_REPLAY'),
      { replayPending: true });
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  if (notice) deferred(onArchiveDeferred, notice);
}

// 只读核对，不能为诊断建目录或打开写锁。只用行摘要核对多份底片的重叠，不折叠相同文字。
function counters() {
  return { files: 0, valid: 0, badEncoding: 0, badJson: 0, badFields: 0, openTail: 0,
    repeats: 0, sameTime: 0, backwards: 0, differentMonth: 0 };
}

function countTape(file, result, all, month = '') {
  const stat = requireFile(file);
  if (!stat) return;
  result.files++;
  if (stat.size && readAt(file, stat.size - 1, 1)[0] !== 10) result.openTail++;
  let previous = -Infinity;
  const seen = new Set();
  for (const raw of readMemoryLines(file)) {
    if (raw === null) { result.badEncoding++; continue; }
    const line = raw.trim();
    if (!line) continue;
    let row;
    try { row = JSON.parse(line); } catch { result.badJson++; continue; }
    try {
      const expected = monthOf(row);
      assertNoCoTKeys(row, 'memory-inbox');
      if (month && expected !== month) result.differentMonth++;
    } catch { result.badFields++; continue; }
    const at = Date.parse(row.at);
    if (at === previous) result.sameTime++;
    if (at < previous) result.backwards++;
    previous = at;
    result.valid++;
    const key = crypto.hash('sha256', line);
    if (seen.has(key)) result.repeats++;
    seen.add(key);
    all.set(key, (all.get(key) ?? 0) + 1);
  }
}

export function inboxMonthFiles(paths) {
  const dir = paths.inboxArchiveDir || path.join(paths.dir, INBOX_ARCHIVE_DIR);
  const info = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!info) return [];
  if (!info.isDirectory()) throw issue('INBOX_INVALID');
  return fs.readdirSync(dir).filter(name => /^\d{4}-\d\d\.jsonl$/.test(name)).sort().map(name => {
    const file = path.join(dir, name);
    if (!requireFile(file)) throw issue('INBOX_CHANGED');
    return file;
  });
}

export function inspectInboxCoverage(paths) {
  const months = () => inboxMonthFiles(paths);
  const older = paths.inbox + '.1';
  const stamp = list => JSON.stringify([paths.inbox, older, ...list].map(file =>
    [file, sourceVersion(file, { digest: true })]));
  const monthFiles = months();
  const before = stamp(monthFiles);
  const monthly = counters(), previous = counters(), active = counters();
  const saved = new Map(), prior = new Map(), now = new Map();
  for (const file of monthFiles) countTape(file, monthly, saved, path.basename(file, '.jsonl'));
  countTape(older, previous, prior);
  countTape(paths.inbox, active, now);
  if (stamp(months()) !== before) throw issue('INBOX_CHANGED');
  if (!monthly.files && !previous.files && !active.files) throw issue('INBOX_MISSING');
  const counts = [monthly, previous, active];
  let uncoveredPrevious = 0;
  for (const [key, n] of prior) uncoveredPrevious += Math.max(0, n - (saved.get(key) ?? 0));
  const distinct = new Set([...saved.keys(), ...prior.keys(), ...now.keys()]).size;
  const invalid = counts.reduce((n, r) => n + r.badEncoding + r.badJson + r.badFields, 0);
  const openTail = counts.reduce((n, r) => n + r.openTail, 0);
  return { ok: true, scope: 'inbox', monthly, previous, active, distinct, uncoveredPrevious, invalid, openTail };
}

// 只缓存整月的行数和摘要。既没有原文，也没有“该月已消费”的结论。
const monthHeads = new Map();
function closedMonth(file, month, heads, initial, portable) {
  const key = () => sourceVersion(file, { digest: true });
  const readRows = parsed => {
    const rows = snapshot(file, initial, parsed).lines;
    if (rows.some(row => !fitsMonth(row, month, portable))) throw issue('INBOX_INVALID');
    if (key() !== initial) throw issue('INBOX_CHANGED');
    return rows.map(row => parsed ? row.event : row.line);
  };
  const load = () => readRows(false);
  // 取证逐月读完，不用维护水位。仍由同一个 load 校验日历、来源版本与内容。
  // 不为算一个不会使用的前缀摘要而把整月另读一遍。
  if (!heads) return { month, load, loadEvents: () => readRows(true) };
  let cached = monthHeads.get(file);
  if (!cached || cached.version !== initial) {
    const values = load();
    cached = { version: initial, head: Object.freeze({ n: values.length, hash: prefixHash(values, values.length) }) };
    monthHeads.set(file, cached);
    if (monthHeads.size > 128) monthHeads.delete(monthHeads.keys().next().value);
  }
  return { month, head: cached.head, start: cached.head.n, load };
}

// Old archives name the month in the writer's local calendar. The event
// itself carries an absolute timestamp. A reader on another machine may
// see a different month only if a civil offset could put it in that file.
// Never infer an author's offset from this, or rewrite a date or a cursor.
function possibleMonths(row) {
  const ms = Date.parse((row.event ?? JSON.parse(row.line)).at);
  return [-12, 14].map(h => new Date(ms + h * 3600_000).toISOString().slice(0, 7));
}

function fitsMonth(row, month, portable) {
  return row.month === month || portable && possibleMonths(row).includes(month);
}

// Evidence only. Readers below validate all blocks, then sort by recorded
// time. Maintenance, append, tape heads and cursors need the original view.
const blockSize = 256 * 1024;
function evidenceBlock(part, month, omit, physical, times) {
  const loadEvents = () => checkedRows(part, true, omit, physical, times).map(row => {
    if (month && !fitsMonth(row, month, true)) throw issue('INBOX_INVALID');
    return row.event;
  });
  return { month, loadEvents, load: loadEvents };
}

// Same rule as additions(), applied without keeping the decoded corpus.
// The checksum only picks a bucket. Compare every byte of the trimmed line,
// including the exact JSON spelling, before treating a copy as an overlap.
function overlaps(index, part, source, save, last, seedOnly = false) {
  let omit, n = 0;
  for (let start = 0; start < part.length;) {
    const cut = part.indexOf(10, start);
    let end = cut < 0 ? part.length : cut;
    if (end > start && part[end - 1] === 13) end--;
    let owner = part, offset = start;
    let line = part.subarray(start, end);
    start = cut < 0 ? part.length : cut + 1;
    if (line[0] !== 123 || line[line.length - 1] !== 125) {
      // Non-standard padding, BOM or blank line. Invalid UTF-8 is fatal.
      try { line = Buffer.from(new TextDecoder('utf-8', { fatal: true }).decode(line).trim()); }
      catch { throw issue('INBOX_INVALID'); }
      owner = line;
      offset = 0;
    }
    if (!line.length) continue;
    const bucket = crc32(line);
    let entry = index.get(bucket);
    while (entry && (entry.length !== line.length ||
        entry.owner.compare(line, 0, line.length, entry.offset, entry.offset + entry.length))) entry = entry.next;
    if (!entry && !last) {
      entry = { owner, offset, length: line.length, source, n: 0, max: 0, next: index.get(bucket) };
      index.set(bucket, entry);
    }
    if (entry && !seedOnly) {
      if (entry.source !== source) {
        entry.source = source;
        entry.n = 0;
        // Keep every physical archive copy. Only the last matching month
        // supplies the baseline for the rotation and the current file.
        if (save) entry.max = 0;
      }
      if (++entry.n > entry.max) entry.max = entry.n;
      else (omit ??= new Set()).add(n);
    }
    n++;
  }
  // A wholly covered block contains only padding and byte-identical rows
  // that will already be checked by an earlier stream.
  return (omit?.size ?? 0) === n ? false : omit;
}

// Large evidence tapes: only the current block and a bounded live index stay in
// memory. A final page can re-read a selected block, never a stale offset.
// The caller must consume the entire iterator before returning any evidence.
function rangedEvidence(file, month, start, part, omit) {
  const length = part.length;
  const stamp = crypto.hash('sha256', part);
  let physical;
  function checkedBytes() {
    if (!requireFile(file)) throw issue('INBOX_CHANGED');
    const bytes = readAt(file, start, length);
    if (crypto.hash('sha256', bytes) !== stamp) throw issue('INBOX_CHANGED');
    return bytes;
  }
  const read = times => {
    const bytes = part ?? checkedBytes();
    part = null;
    const indexes = physical ? undefined : [];
    const events = evidenceBlock(bytes, month, omit, indexes, times).loadEvents();
    // Only publish positions after every retained row passed the original
    // UTF-8, time, month and content checks. Never cache any message body.
    if (indexes) physical = Uint32Array.from(indexes);
    return events;
  };
  function reload(positions) {
    if (!physical || !Array.isArray(positions)) throw issue('INBOX_INVALID');
    const wanted = [...new Set(positions)].sort((a, b) => a - b);
    if (wanted.some(i => !Number.isSafeInteger(i) || i < 0 || i >= physical.length)) throw issue('INBOX_INVALID');
    // Authenticate the ENTIRE block again, including omitted lines. UTF-8
    // LF is always a single byte, even when neighboring characters are not.
    // Positions count original lines, including every blank and overlap.
    const bytes = checkedBytes();
    const values = [];
    let line = 0, offset = 0;
    for (const index of wanted) {
      while (line < physical[index]) {
        offset = bytes.indexOf(10, offset) + 1;
        if (!offset) throw issue('INBOX_CHANGED');
        line++;
      }
      const end = bytes.indexOf(10, offset);
      values[index] = JSON.parse(bytes.toString('utf8', offset, end < 0 ? length : end).trim());
    }
    return values;
  }
  const loadEvents = () => read();
  // Use the exact instants from the successful calendar check only in
  // this first pass. No Date objects or event fields are retained.
  const dated = () => {
    const times = [];
    return { values: read(times), times };
  };
  return { month, loadEvents, load: loadEvents, dated, reload };
}

function* pagedEvidence(before, current, overlap) {
  // Only a live or rotating line can require de-duplication. Seed the table
  // with these lines without counting them, then count the matching archive
  // copies in physical order. A hash hit still requires an exact byte match.
  const live = before.length - 2;
  const index = overlap ? new Map() : null;
  if (index) for (const [file, version] of before.slice(live)) {
    if (!version) continue;
    const size = parseInt(version, 10);
    if (requireFile(file)?.size !== size) throw issue('INBOX_CHANGED');
    const bytes = readAt(file, 0, size);
    if (contentVersion(size, crypto.hash('sha256', bytes)) !== version) throw issue('INBOX_CHANGED');
    overlaps(index, bytes, -1, false, false, true);
  }
  for (const [source, [file, version]] of before.entries()) {
    const stat = requireFile(file);
    if (!stat && !version) continue;
    if (!stat || stat.size !== parseInt(version, 10)) throw issue('INBOX_CHANGED');
    const month = source < before.length - 2 ? path.basename(file, '.jsonl') : null;
    const fd = fs.openSync(file, 'r');
    try {
      const hash = crypto.createHash('sha256');
      let start = 0, carry = [];
      for (let pos = 0; pos < stat.size;) {
        const part = readAt(fd, pos, Math.min(blockSize, stat.size - pos));
        hash.update(part);
        pos += part.length;
        const end = pos === stat.size ? part.length : part.lastIndexOf(10) + 1;
        if (!end) { carry.push(part); continue; }
        const head = part.subarray(0, end);
        const chunk = carry.length ? Buffer.concat([...carry, head]) : head;
        const omit = index ? overlaps(index, chunk, source, !!month, true) : null;
        if (omit !== false) yield rangedEvidence(file, month, start, chunk, omit);
        start += chunk.length;
        carry = end === part.length ? [] : [part.subarray(end)];
      }
      if (contentVersion(stat.size, hash.digest('hex')) !== version) throw issue('INBOX_CHANGED');
    } finally { fs.closeSync(fd); }
  }
  if (JSON.stringify(before) !== JSON.stringify(current())) throw issue('INBOX_CHANGED');
}

function evidenceBlocks(before) {
  // Small files and very large collections keep the normal per-month
  // path. Never pin an unbounded set of UTF-8 buffers in this view.
  const sizes = before.map(([, key]) => key ? parseInt(key, 10) : 0);
  if (!sizes.some(n => n >= 4 * 1024 * 1024) || sizes.reduce((a, b) => a + b, 0) > 512 * 1024 * 1024) return;
  const live = before.length - 2;
  const files = [];
  for (const [source, [file, version]] of before.entries()) {
    const stat = requireFile(file);
    if (!stat && !version) continue;
    if (!stat || stat.size !== sizes[source]) throw issue('INBOX_CHANGED');
    if (!stat.size) continue;
    const bytes = readAt(file, 0, stat.size);
    if (contentVersion(bytes.length, crypto.hash('sha256', bytes)) !== version) throw issue('INBOX_CHANGED');
    const month = source < live ? path.basename(file, '.jsonl') : null;
    // Rotation and active identical, including line order and repeats.
    // Never collapse two archive files, even if all bytes are identical.
    if (source > live && files.at(-1)?.source === live && bytes.equals(files.at(-1).bytes)) continue;
    files.push({ source, month, bytes });
  }
  const last = files.at(-1)?.source;
  const index = last >= live && files.length > 1 ? new Map() : null;
  const streams = [];
  for (const { source, month, bytes } of files) {
    for (let start = 0; start < bytes.length;) {
      const cut = bytes.indexOf(10, start + blockSize);
      const end = cut < 0 ? bytes.length : cut + 1;
      const part = bytes.subarray(start, end);
      const omit = index ? overlaps(index, part, source, !!month, source === last) : null;
      if (omit !== false) streams.push(evidenceBlock(part, month, omit));
      start = end;
    }
  }
  return streams;
}

// 以写者实际使用的归档次序，预演“现在轮转会得到什么”。轮转件复制到月档不会改变该月的前缀。
// 一次维护的两个读者共用这份只读输入，分别保存自己的进度。没有为读创建锁文件。
export function readInboxJournal(paths, { heads = true, portable = false, evidenceOnly = false, sequential = false } = {}) {
  if ((portable && heads) || (evidenceOnly && !portable)) throw issue('INBOX_INVALID');
  const files = () => [...inboxMonthFiles(paths), paths.inbox + '.1', paths.inbox];
  const version = list => list.map(file => [file, sourceVersion(file, { digest: true })]);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const list = files(), before = version(list), versions = new Map(before);
      if (evidenceOnly) {
        if (sequential) {
          const sizes = before.map(([, key]) => key ? parseInt(key, 10) : 0);
          const liveBytes = sizes.at(-1) + sizes.at(-2);
          const overlap = liveBytes > 0 && sizes.filter(Boolean).length > 1;
          if (sizes.reduce((a, b) => a + b, 0) > 16 * 1024 * 1024 &&
              (!overlap || liveBytes <= 8 * 1024 * 1024))
            return { streams: pagedEvidence(before, () => version(files()), overlap) };
        }
        const chunks = evidenceBlocks(before);
        if (chunks) {
          if (JSON.stringify(before) !== JSON.stringify(version(files()))) continue;
          return { streams: chunks };
        }
      }
      const groups = new Map();
      const get = month => {
        if (!groups.has(month)) groups.set(month, { saved: [], parts: [[], []] });
        return groups.get(month);
      };
      const active = new Set(), adjacent = new Set(), existing = new Map();
      for (const [i, file] of list.slice(-2).entries()) {
        for (const row of snapshot(file, versions.get(file)).lines) {
          const { month, line } = row;
          get(month).parts[i].push(line);
          active.add(line);
          if (portable) for (const m of possibleMonths(row)) if (m !== month) adjacent.add(m);
        }
      }
      const streams = [];
      for (const file of list.slice(0, -2)) {
        const month = path.basename(file, '.jsonl');
        if (!groups.has(month) && !adjacent.has(month)) {
          streams.push(closedMonth(file, month, heads, versions.get(file), portable));
          continue;
        }
        const rows = snapshot(file, versions.get(file)).lines;
        if (rows.some(row => !fitsMonth(row, month, portable))) throw issue('INBOX_INVALID');
        get(month).saved = rows;
        if (portable) for (const { line } of rows) if (active.has(line)) existing.set(line, month);
      }
      // Route exact live/rotation overlaps to their physical archive before
      // taking the maximum multiplicity. Separate archive copies remain
      // separate claims. A repeated line in one file must never disappear.
      if (existing.size) {
        const pending = [];
        for (const [month, group] of groups) {
          pending.push([month, group.parts]);
          group.parts = [[], []];
        }
        for (const [month, parts] of pending) for (const [i, part] of parts.entries()) {
          for (const line of part) get(existing.get(line) ?? month).parts[i].push(line);
        }
      }
      if (JSON.stringify(before) !== JSON.stringify(version(files()))) continue;
      for (const month of [...groups.keys()].sort()) {
        const { saved, parts } = groups.get(month);
        const values = saved.map(r => r.line).concat(additions(saved, parts));
        // 首次接入只认 .1 和当前文件。单独迁入的老月档不是重演指令。
        const start = values.findIndex(line => active.has(line));
        streams.push({ month, values, start: start < 0 ? values.length : start });
      }
      streams.sort((a, b) => a.month.localeCompare(b.month));
      return { streams, active };
    } catch (error) {
      if (attempt === 2) throw issue(error?.code === 'INBOX_INVALID' ? 'INBOX_INVALID' : 'INBOX_CHANGED');
    }
  }
  throw issue('INBOX_CHANGED');
}

// 与入档写者共用同一种引用。没有账号的历史格式还得另核会话。
export function receiptRefs(row) {
  if (!row?.conversationKey || (row.eventKind && row.eventKind !== 'message') ||
      typeof row.text !== 'string' || !row.text.trim()) return [];
  const at = typeof row.at === 'number' ? row.at : Date.parse(row.at);
  if (!Number.isSafeInteger(at) || !Number.isFinite(new Date(at).getTime())) return [];
  const account = accountScopeOf(row);
  const refs = [recordedReceipt(row, at, account)];
  if (!account && !row.original_text_hash) refs.push('msg:' + crypto.hash('sha256', receiptBody(row, at)).slice(0, 20));
  return refs;
}

function receiptBody(row, at) {
  return [at, row.senderId ?? '', row.isSelf === true ? 1 : 0, row.text.trim()].join('|');
}

// Same current receipt for a journal row whose timestamp and scope have
// already been validated. Only identifies a candidate. It grants no access.
export function recordedReceipt(row, at, account) {
  return dialogueRef(account, row.conversationKey, row.messageId, receiptBody(row, at), row.original_text_hash);
}

// 一个旧指针只覆盖发言时间、发信方、本人标记和全文，不能省略账号与会话核对。
// 索引只活在本次读取中。所有同键命中都留下，不能用最后一行盖掉另一条证据。
export function dialogueReceipts(dir, records) {
  const groups = new Map(), entries = new Map();
  const validScope = (r, account) => !['qq_scope', 'qqScope'].some(k =>
    Object.hasOwn(r, k) && (!account || account !== r[k]));
  const scope = (r, key) => {
    const account = accountScopeOf(r);
    return key && validScope(r, account) ? JSON.stringify([account, key]) : '';
  };
  // 范围外的发言不影响核验。范围字段缺失或互相矛盾，不能当成已知的另一场对话。
  // 只为用到的范围建时间索引。null 是来源不明，星号只用于旧档查询全部账号。
  const buckets = new Map();
  const timeline = (account, key) => {
    const id = JSON.stringify([account, key]);
    if (!buckets.has(id)) buckets.set(id, []);
    return buckets.get(id);
  };
  const intervals = (account, key) => (account ? [account, null] : ['*'])
    .flatMap(a => [timeline(a, key), timeline(a, null)]);
  const indexTime = row => {
    if ((row.eventKind && row.eventKind !== 'message') || typeof row.text !== 'string' || !row.text.trim()) return;
    const at = typeof row.at === 'number' ? row.at : Date.parse(row.at);
    if (!Number.isSafeInteger(at)) return;
    const key = typeof row.conversationKey === 'string' && /^(?:private|group):\S+$/.test(row.conversationKey) &&
      (!Object.hasOwn(row, 'conversation_key') || row.conversationKey === row.conversation_key) ? row.conversationKey : null;
    const tag = accountScopeOf(row);
    const account = tag && validScope(row, tag) ? tag : null;
    for (const a of [account, '*']) buckets.get(JSON.stringify([a, key]))?.push(at);
  };
  for (const record of records) {
    const p = record?.payload;
    if (record?.provenance?.source_type !== 'first_hand_dialogue' || p?.turns?.length ||
        !Array.isArray(record.evidence_refs) || !record.evidence_refs.length) continue;
    const key = scope(p, p?.conversation_key);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, { byRef: new Map(), times: intervals(accountScopeOf(p), p.conversation_key) });
    const group = groups.get(key);
    const slots = record.evidence_refs.map(ref => {
      if (!group.byRef.has(ref)) group.byRef.set(ref, { claims: 0, hits: [] });
      const slot = group.byRef.get(ref);
      slot.claims++;
      return slot;
    });
    entries.set(record, { slots, times: group.times });
  }
  if (!entries.size) return entries;
  const paths = { dir, inbox: path.join(dir, 'memory-inbox.jsonl') };
  const version = () => JSON.stringify([...inboxMonthFiles(paths), paths.inbox + '.1', paths.inbox].map(file =>
    [file, requireFile(file) && sourceVersion(file, { digest: true })]));
  const before = version();
  const journal = readInboxJournal(paths, { heads: false, portable: true });
  let index = 0;
  for (const stream of journal.streams) {
    for (const line of stream.values ?? stream.load()) {
      index++;
      const row = JSON.parse(line);
      indexTime(row);
      const group = groups.get(scope(row, row.conversationKey));
      if (!group) continue;
      const refs = receiptRefs(row);
      if (!refs.length) continue;
      const at = typeof row.at === 'number' ? row.at : Date.parse(row.at);
      const [current] = refs;
      const matched = refs.filter(ref => group.byRef.has(ref));
      for (const ref of matched) {
        group.byRef.get(ref).hits.push({ index, at, row, legacy: ref !== current, ambiguous: matched.length !== 1 });
      }
    }
  }
  if (version() !== before) throw issue('INBOX_CHANGED');
  for (const times of buckets.values()) times.sort((a, b) => a - b);
  return entries;
}

// 查闭区间。不能为每个旧段重扫全部历史，也不能假定跨月补写的次序单调。
function receiptsThrough(times, at, include) {
  let lo = 0, hi = times.length;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (times[mid] < at || (include && times[mid] === at)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// 更强的正向证明。必须能逐项复算旧写者的整段内容和顺序。它和只用于保护的
// 候选摘要分开，不能凭显示名、去重或文本分行生成新的编号或作者。
export function verifiedOldTurns(record, entry) {
  const p = record?.payload, refs = record?.evidence_refs, span = record?.event_span;
  if (!entry || !p || p.turns !== undefined || record.epistemic_degraded ||
      record.provenance?.source_type !== 'first_hand_dialogue' || record.epistemic?.claim_level !== 'observed_utterance' ||
      record.privacy_domain !== 'shared_with_owner' || p.private_dialogue !== undefined ||
      !/^private:[^\s]+$/.test(p.conversation_key) || record.provenance.channel !== p.conversation_key ||
      !Array.isArray(refs) || !refs.length || refs.length !== p.message_count || entry.slots.length !== refs.length ||
      record.trace_id !== 'tr_ev_' + crypto.hash('sha256', refs.join('|')).slice(0, 16) ||
      record.content_hash !== computeTraceHash(record) || record.provenance.wake_reasons !== undefined) return null;
  const turns = [];
  let previous;
  for (const [i, slot] of entry.slots.entries()) {
    if (slot.claims !== 1 || slot.hits.length !== 1) return null;
    const hit = slot.hits[0];
    const { row, at, index, legacy } = hit;
    if (hit.ambiguous || receiptRefs(row)[legacy ? 1 : 0] !== refs[i] || (previous && (at < previous.at || (at === previous.at && index <= previous.index))) ||
        row.at !== new Date(at).toISOString() || row.conversationKey !== p.conversation_key ||
        accountScopeOf(row) !== accountScopeOf(record) || !inboxPrivate(row) || rawOnlyMessage(row) ||
        row.replyToMessageId || row.replyToMessageIds || row.replyIncomplete || row.wakeReason ||
        row.original_text_hash || (legacy && row.messageId != null)) return null;
    const role = receivedAuthor(row);
    if (role !== 'self' && role !== 'owner') return null;
    const name = String(row.sender ?? '').trim();
    const speaker = role === 'self' ? '我' : name ? attributionName(name) : '他';
    const full = row.text.trim();
    if (!speaker || !full || full.startsWith('/')) return null;
    const text = sliceHead(full, 600);
    if (row.messageId != null && (typeof row.messageId !== 'string' || !/^-?[1-9]\d{0,15}$/.test(row.messageId)
        || !Number.isSafeInteger(Number(row.messageId)))) return null;
    turns.push({
      ref: refs[i], at: row.at, speaker, is_self: role === 'self', attribution: role, text,
      ...(row.messageId && { message_id: row.messageId }),
      ...inboxSendFields(row),
      ...(text !== full && { text_hash: computeTextHash(full) }),
    });
    previous = hit;
  }
  if (turns[0].at !== span?.start_at || turns.at(-1).at !== span?.end_at ||
      p.text !== turns.map(t => t.speaker + '：' + t.text).join('\n') ||
      JSON.stringify(p.speakers) !== JSON.stringify([...new Set(turns.map(t => t.speaker))])) return null;
  const from = Date.parse(span.start_at), to = Date.parse(span.end_at);
  const count = entry.times.reduce((sum, times) => sum + receiptsThrough(times, to, true) - receiptsThrough(times, from, false), 0);
  if (count !== turns.length) return null;
  return turns;
}

// 收件能证明旧段的文字划分，不构成新发言、引用或长期绑定。
// 读取身份要比保护旧材料更严格。逐人核私聊对端，拒绝别名冲突或一段出现多个本人账号。
export function receiptAttribution(record, entry) {
  const turns = verifiedOldTurns(record, entry);
  if (!turns) return null;
  const p = record.payload;
  const peer = p.conversation_key.slice('private:'.length);
  const validId = id => (typeof id === 'string' || typeof id === 'number') &&
    /^[1-9]\d{0,15}$/.test(String(id)) && Number.isSafeInteger(Number(id));
  if (!validId(peer) || record.qqScope !== undefined || record.qq_scope !== undefined ||
      p.qqScope !== undefined || p.conversationKey !== undefined ||
      (p.qq_scope !== undefined && (p.qq_scope !== accountScopeOf(record) || p.qq_scope === accountKey(peer)))) return null;
  let self = '';
  for (const slot of entry.slots) {
    const { row } = slot.hits[0];
    if (row.platform !== 'qq' || (row.kind !== undefined && row.kind !== 'private') ||
        (row.private !== undefined && row.private !== true) || row.qqScope !== p.qq_scope ||
        row.qq_scope !== undefined || row.conversation_key !== undefined ||
        typeof row.isSelf !== 'boolean' || row.isOwner !== !row.isSelf || !validId(row.senderId)) return null;
    const sender = String(row.senderId);
    if (row.isSelf) {
      if (sender === peer || (self && self !== sender) || (p.qq_scope && p.qq_scope !== accountKey(sender))) return null;
      self = sender;
    } else if (sender !== peer) return null;
  }
  return turns;
}

function prefixHash(values, count) {
  const digest = crypto.createHash('sha256');
  for (let i = 0; i < count; i++) {
    const item = values[i];
    digest.update(typeof item === 'string' ? item.trim() : JSON.stringify(item) ?? '');
    digest.update('\n');
  }
  return digest.digest('hex');
}

// 仅在已读前缀逐行可证时，放行同毫秒或迟到的新行。输入数组也可以是独立增量，
// 这种情况下无法证明两批之间的先后，保留原有时间水位和短期去重。
export function planInboxRead(values, { journal, checkpoint, recovery, watermark = 0 } = {}) {
  const layout = journal ? 'month-v1' : 'batch-v1';
  const streams = journal?.streams ?? [{ month: 'batch', values, start: 0 }];
  const prior = checkpoint ?? recovery;
  const known = prior?.layout === layout && prior.heads && typeof prior.heads === 'object';
  const restoring = known && !checkpoint;
  const heads = {}, starts = {}, entries = [];
  let skipped = 0, changed = 0;
  for (const stream of streams) {
    const { month, start } = stream;
    let head = known && prior.heads[month];
    const closed = stream.head;
    if (closed && (!known || (closed.n === head?.n && closed.hash === head.hash
      && (!restoring || prior.starts?.[month] === closed.n)))) {
      // 热卡和原迹分别核对。只要一个读者落后，就由该读者回读对应的月份。
      heads[month] = head?.previous ? head : closed;
      starts[month] = closed.n;
      skipped += closed.n;
      continue;
    }
    const rows = stream.values ?? stream.load();
    const n = rows.length;
    const matches = h => h && Number.isSafeInteger(h.n) && h.n >= 0 && h.n <= n && prefixHash(rows, h.n) === h.hash;
    // 暂时用较短副本替换后，还原原件不能把已经消费的末尾再发一次。
    if (journal && matches(head?.previous)) head = head.previous;
    const exact = matches(head);
    heads[month] = { n, hash: exact && head.n === n ? head.hash : prefixHash(rows, n) };
    if (journal && head) {
      const longest = (head.previous?.n ?? 0) > head.n ? head.previous : head;
      if (longest.n > n) heads[month].previous = { n: longest.n, hash: longest.hash };
    }
    starts[month] = start;
    if (head && !exact && journal) changed++;
    const newMonth = known && !head && journal;
    const boundary = exact ? head.n : newMonth ? 0 : n;
    let begin = exact ? head.n : newMonth ? 0 : start;
    // 运行文件未写成、丢失或恢复时，允许从首次核对的窗口重新计算未提交事件。
    // 既有 evidence_refs 仍要去重，不把已封存的原迹再写一遍。
    if (restoring && exact) {
      const from = prior.starts?.[month];
      begin = Number.isSafeInteger(from) && from >= 0 && from <= head.n ? from : head.n;
    }
    skipped += begin;
    for (let i = begin; i < n; i++) {
      if (journal && !exact && !newMonth && !journal.active.has(rows[i])) { skipped++; continue; }
      entries.push({ value: rows[i], appended: i >= boundary });
    }
  }
  if (journal && known) {
    for (const [month, head] of Object.entries(prior.heads)) {
      if (/^\d{4}-\d\d$/.test(month) && !Object.hasOwn(heads, month)) {
        heads[month] = head;
        changed++;
      }
    }
  }
  const next = { layout, heads };
  return {
    entries, skipped, changed, next,
    watermark: restoring ? Number(prior.watermark) || 0 : watermark,
    origin: { ...next, watermark, starts },
  };
}
