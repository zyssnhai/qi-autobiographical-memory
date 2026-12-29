// Only the model-facing view is compacted. Stored messages and console/API data
// retain the original fields for display, media retrieval and troubleshooting.
const DEFAULT_FALSE_FIELDS = new Set([
  'quoteTargetIsSelf', 'isOwner', 'isSelf', 'hasMedia', 'hasForward'
]);
const OPTIONAL_FIELDS = new Set([
  'seq', 'messageId', 'sender', 'userId', 'text', 'plain', 'tail', 'kind',
  'ownerLabel', 'media', 'forwardIds', 'nestedForwardIds'
]);

function isRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isEmpty(value) {
  return value == null || value === '' || (Array.isArray(value) && value.length === 0);
}

function compactMedia(media, canResolveByMessage) {
  return media.map((item, index) => {
    if (!isRecord(item)) return item;
    const result = { ...item };
    // A local seq is a bridge message handle accepted by qq_get_message_images.
    // Forwarded nodes only have messageSeq, and may not be locally resolvable:
    // keep their transport references, even when they happen to have messageId.
    if (canResolveByMessage) {
      delete result.file;
      delete result.url;
      for (const field of ['uin','resId','emojiKey','emojiPackageId','emojiId']) delete result[field];
      // Match the image tool's one-based ordering; never filter/reorder items.
      if (result.index == null) result.index = index + 1;
    } else if (result.file === result.url) {
      delete result.file;
    }
    for (const key of ['file', 'url', 'faceId']) {
      if (isEmpty(result[key])) delete result[key];
    }
    return result;
  });
}

// 旧窗口在第 200 个 UTF-16 单元处截取，遇到代理对可能只留 199。
// 只有新收件知道当时有没有截。旧件在边界上不能凭长度认定完整。
export function previewFlags(row, plain = false) {
  if (!row || row.recalled) return {};
  const known = plain && typeof row.plainTruncated === 'boolean' ? row.plainTruncated : row.textTruncated;
  if (typeof known === 'boolean' && row.truncationUnknown !== true) return { textTruncated: known };
  const text = String((plain ? row.plain : row.text) ?? row.text ?? row.plain ?? '');
  return row.truncationUnknown || text.length === 199 || text.length === 200
    ? { textTruncated: true, truncationUnknown: true } : {};
}

const segmentKinds = new Set(['text','reply','mention','image','face','sticker','voice','file','video','forward','card','unknown']);
// 每一项是本条自身文字的 UTF-16 右开终点。引用只占序位，永不包括展开的引文。
// 不能把按原话量出的距离套给节选、替换后的正文或不同来源的详情。
function checkedEnds(order, ends, text) {
  if (typeof text !== 'string' || !text || text.length > 40000 || !text.isWellFormed() ||
      !Array.isArray(ends) || ends.length !== order.length || ends.at(-1) !== text.length) return;
  let start = 0;
  for (let i = 0; i < order.length; i++) {
    const end = ends[i], kind = order[i];
    if (!Number.isSafeInteger(end) || end < start || end > text.length ||
        (kind === 'reply' ? end !== start : kind !== 'text' && end === start) ||
        /[\uDC00-\uDFFF]/.test(text[end] ?? '')) return;
    const part = text.slice(start,end);
    if ((kind === 'image' && part !== '[图片]') || (kind === 'voice' && part !== '[语音]') ||
        (kind === 'video' && part !== '[视频]') || (kind === 'card' && part !== '[卡片消息]') ||
        (kind === 'mention' && !part.startsWith('@')) ||
        (kind === 'file' && !part.startsWith('[文件')) || (kind === 'forward' && !part.startsWith('[转发消息')) ||
        ((kind === 'face' || kind === 'sticker') && !part.startsWith('[表情'))) return;
    start = end;
  }
  return Array.from(ends);
}

export function segmentView(message, displayed = message?.plain ?? message?.text) {
  if (message?.recalled || message?.unavailable || !Array.isArray(message?.segmentOrder) || !message.segmentOrder.length) return {};
  const segmentOrder = Array.from(message.segmentOrder.slice(0,64), kind => segmentKinds.has(kind) ? kind : 'unknown');
  if (message.segmentOrderIncomplete || message.segmentOrder.length > 64 || segmentOrder.includes('unknown')) {
    return { segmentOrder, segmentOrderIncomplete: true };
  }
  const own = message.plain ?? message.text;
  if (message.segmentEnds && !message.truncationUnknown && !(message.plainTruncated ?? message.textTruncated)) {
    const ends = checkedEnds(segmentOrder, message.segmentEnds, own);
    if (ends && own === displayed) return { segmentOrder, segmentEnds: ends };
    // 只重投影短快照既定的空白折叠，不能用相同长度猜测内容相同。
    if (ends && own.length <= 200 && own.trim() === own && own.replace(/\s+/g, ' ') === displayed) {
      const projected = ends.map(end => own.slice(0,end).replace(/\s+/g, ' ').length);
      if (checkedEnds(segmentOrder, projected, displayed)) return { segmentOrder, segmentEnds: projected };
    }
  }
  return { segmentOrder };
}

// 补读时只交本页的交集。起点从 page.start 和前项的终点继承，保留全信的原段编号。
export function letterParts(order, ends, start, end) {
  if (!ends) return;
  const parts = [];
  let from = 0;
  for (let i = 0; i < ends.length && from < end; i++) {
    if (ends[i] > Math.max(start, from)) parts.push([i+1, order[i], Math.min(ends[i],end)]);
    from = ends[i];
  }
  return parts;
}

export function validLetterParts({ parts, start, end, text }) {
  if (!Array.isArray(parts) || !parts.length || parts.length > 64) return false;
  let prev = 0, from = start;
  for (const item of parts) {
    if (!Array.isArray(item) || item.length !== 3) return false;
    const [index, kind, to] = item;
    if (!Number.isSafeInteger(index) || index <= prev || index > 64 || !segmentKinds.has(kind) ||
        kind === 'unknown' || kind === 'reply' || !Number.isSafeInteger(to) || to <= from || to > end ||
        /[\uDC00-\uDFFF]/.test(text[to - start] ?? '')) return false;
    prev = index;
    from = to;
  }
  return from === end;
}

export function compactModelMessage(message) {
  // 先去掉窗口内部凭据，另一个宿主上下文里的对象也不能按原样放行。
  if (message && typeof message === 'object' && Object.hasOwn(message, 'recallReview')) {
    message = { ...message };
    delete message.recallReview;
  }
  if (!isRecord(message)) return message;
  const result = { ...message, ...previewFlags(message) };
  delete result.segmentOrder;
  delete result.segmentOrderIncomplete;
  delete result.segmentEnds;
  Object.assign(result, segmentView(message));
  // No trimming or truncation: differing plain text can contain resolved quote
  // context, and tail can carry the end of a long message absent from text.
  const seenText = new Set();
  for (const key of ['text', 'plain', 'tail']) {
    if (typeof result[key] !== 'string') continue;
    if (seenText.has(result[key])) delete result[key];
    else seenText.add(result[key]);
  }
  for (const key of OPTIONAL_FIELDS) {
    if (isEmpty(result[key])) delete result[key];
  }
  for (const key of DEFAULT_FALSE_FIELDS) {
    if (result[key] === false) delete result[key];
  }
  if (Array.isArray(result.media)) {
    // 本人补收项没有未读 seq，仍在近期窗口，可用真实消息号取图。转发节点另有 messageSeq。
    const selfHistory = message.history === true && message.isSelf === true && !('messageSeq' in message) &&
      typeof message.messageId === 'string' && /^-?[1-9]\d*$/.test(message.messageId) && Number.isSafeInteger(Number(message.messageId));
    const canResolveByMessage = (Number.isSafeInteger(message.seq) && message.seq > 0) || selfHistory;
    result.media = compactMedia(result.media, canResolveByMessage);
  }
  return result;
}

export function compactModelData(data) {
  if (Array.isArray(data)) return data.map(compactModelData);
  if (!isRecord(data)) return data;
  return Object.fromEntries(Object.entries(data).map(([key, value]) => [
    key,
    (key === 'messages' || key === 'newMessages') && Array.isArray(value)
      ? value.map(compactModelMessage)
      : compactModelData(value)
  ]));
}

export function serializeModelData(data) {
  return JSON.stringify(compactModelData(data), (k, value) => k === 'recallReview' ? undefined : value);
}
