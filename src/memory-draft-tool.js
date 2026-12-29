/**
 * memory_draft 工具（2026-12-06）——系统在你安静的时候替你起草的梗概，你来决定要不要。
 * 单独成文件的原因同 memory-sovereignty-tool.js：mcp-host 一 import 就连 stdio，测试没法调。
 * 这里不调用任何模型（只读写草案文件）；采纳 / 拒绝都是你的动作，参数里没有 origin。
 *
 *   list     看现在有哪些草案（30 天没采纳会自动消失）
 *   adopt    采纳一份：变成正式梗概（可以顺手改写 summary），并记一条你的看法（L3）
 *   dismiss  不要这份：立刻删掉
 */
import { hash } from 'node:crypto';
import path from 'node:path';
import { GIST_DRAFTS_FILE, GIST_DRAFT_GENERATOR, adoptDraft, buildDraftPrompt, dismissDraft,
  draftReviewToken, listDrafts, readDrafts, validateDraftOutput } from './memory-gist-draft.js';
import { memoryReferenceKey, sourceVersion, traceIndex } from './memory-source-cache.js';
import { flashedDialogue } from './memory-recall-inject.js';

// 供已校验的原私聊在取证前检查。核对码只标识当时列出的版本。
// 已到期、材料变了、索引与原稿对不上，或只能找到一段未直接引用的背景，都不交出。
// 将有效区间也放进取证版本。文件不变时，排队或翻页仍可能跨过期时刻。
const live = (d, now) => Date.parse(d.created_at) <= now && now < Date.parse(d.expires_at);

export function draftCitationStamp(dir, id) {
  const version = sourceVersion(path.join(dir, GIST_DRAFTS_FILE), { digest: true });
  const rows = readDrafts(dir, { strict: true }).filter(d => d.draft_id === id);
  const current = rows.length === 1 && live(rows[0], Date.now());
  return hash('sha256', JSON.stringify(['draft-ref-v1', version, current]));
}

// 查证器只能拿到所选一段的版本。草案正文、其他引用号和输入列表留在此工具内。
export function draftCitationVersion(source, { draft_id, expected_review, trace_id }, revision) {
  const { memoryDir: dir, account, originalAccount, key } = source;
  if (!account || account !== originalAccount || !/^private:[1-9]\d{0,15}$/.test(key)) return;
  if (typeof revision !== 'string' || !/^[a-f0-9]{64}$/u.test(revision)) return;
  const d = listDrafts(dir, { strict: true }).find(row => row.draft_id === draft_id);
  if (!d || !live(d, Date.now()) || draftReviewToken(dir, d, revision) !== expected_review ||
      d.generator !== GIST_DRAFT_GENERATOR || d.origin !== 'system_draft' ||
      d.perspective !== 'third_person_reflective' || d.schema_version !== '2.1' ||
      d.draft_id.split('_')[1] !== Date.parse(d.created_at).toString(36) ||
      d.draft_inputs?.version !== 2 || !d.trace_refs.includes(trace_id)) return;
  const ids = d.draft_inputs.refs;
  const index = traceIndex(path.join(dir, 'traces.jsonl'));
  const records = ids.map(id => index.get(id));
  if (records.some(r => !r)) return;
  // 只按原稿用过的完整原迹重建，不从今天的同日记录补条或重新筛选。
  const prompt = buildDraftPrompt({ records }, { maxInputChars: Infinity });
  if (prompt.prompt_hash !== d.prompt_hash || prompt.inputs.hash !== d.draft_inputs.hash ||
      JSON.stringify(prompt.traceIds) !== JSON.stringify(ids)) return;
  const summary = d.summary.replace(/\[(tr_ev_[a-f0-9]{16})\]/gu, (_, id) => '[' + (ids.indexOf(id) + 1) + ']');
  const checked = validateDraftOutput(JSON.stringify({ summary }), ids);
  if (!checked.ok || checked.summary !== d.summary || JSON.stringify(checked.cited) !== JSON.stringify(d.trace_refs)) return;
  for (const r of records) {
    if (r.trace_id !== trace_id && !flashedDialogue(source, r.trace_id, memoryReferenceKey(r))) return;
  }
  return memoryReferenceKey(index.get(trace_id));
}

export const MEMORY_DRAFT_ACTIONS = Object.freeze(['list', 'adopt', 'dismiss']);

/**
 * @param {{memoryDir:string, action:string, draft_id?:string, summary?:string, why?:string, now?:number,
 *   read_cursor?:string, expected_review?:string, revision?:string, requireReview?:boolean}} input
 * @returns {{ok:boolean, text:string, read_cursor?:string}}
 */
export function runMemoryDraft({ memoryDir, action, draft_id, summary, why, now = Date.now(),
  read_cursor, expected_review, revision, requireReview = false } = {}) {
  if (!memoryDir) return { ok: false, text: '找不到记忆目录。' };
  const act = String(action ?? '').trim();
  if (!MEMORY_DRAFT_ACTIONS.includes(act)) return { ok: false, text: `不认识的动作：${act || '(空)'}。可以用：${MEMORY_DRAFT_ACTIONS.join(' / ')}` };
  if ((read_cursor !== undefined && (act !== 'list' || typeof read_cursor !== 'string')) ||
    (act === 'list' && expected_review !== undefined))
    return { ok: false, code: 'DRAFT_QUERY_INVALID', text: '续读码只用于 list，核对码只用于 adopt 或 dismiss。' };
  if ((act !== 'adopt' && (summary !== undefined || why !== undefined))
    || (act === 'list' && draft_id !== undefined))
    return { ok: false, code: 'DRAFT_QUERY_INVALID', text: '只有 adopt 可以附上改写和理由。list 无需指定草案编号。' };
  if (requireReview && act !== 'list') {
    if (typeof expected_review !== 'string' || !expected_review || typeof draft_id !== 'string'
      || !draft_id || draft_id.trim() !== draft_id)
      return { ok: false, code: 'DRAFT_REVIEW_REQUIRED', text: '请用 list 找到要处理的那一份，原样带回 draft_id 和对应的 expected_review。本次未处理。' };
    if (summary !== undefined && (typeof summary !== 'string' || !summary.trim()))
      return { ok: false, code: 'DRAFT_INPUT_INVALID', text: '改写内容为空，本次未采纳。想采用原稿时请省略 summary。' };
  }
  if (act === 'list') {
    let drafts;
    try { drafts = listDrafts(memoryDir, { now, strict: true }); }
    catch { return { ok: false, code: 'DRAFT_UNVERIFIED', text: '暂时无法核对草案或依据。请检查记录是否完整后再用 list。' }; }
    const tokens = drafts.map(d => draftReviewToken(memoryDir, d, revision));
    const sign = n => 'dl1.' + n + '.' + hash('sha256', JSON.stringify([n, tokens])).slice(0, 32);
    const offset = read_cursor === undefined ? 0 : Number(/^dl1\.([1-9]\d{0,8})\.[a-f0-9]{32}$/.exec(read_cursor)?.[1]);
    if (read_cursor !== undefined && (!Number.isInteger(offset) || offset >= drafts.length || read_cursor !== sign(offset)))
      return { ok: false, code: 'DRAFT_LIST_CHANGED', text: '无法核对这一页。请去掉 read_cursor，从 list 重新查看。' };
    if (!drafts.length) return { ok: true, text: '现在没有整理草案。' };
    const lines = [`有 ${drafts.length} 份整理草案（系统起草的，不是你的记忆；不采纳就当没有，到期自动清理）：`];
    const end = Math.min(offset + 20, drafts.length);
    for (let i = offset; i < end; i++) {
      const d = drafts[i];
      const days = Math.max(0, Math.ceil((Date.parse(d.expires_at) - now) / 86_400_000));
      lines.push(`- ${d.draft_id}：${d.summary}（还剩 ${days} 天）`, '  expected_review=' + tokens[i]);
    }
    if (revision && drafts.slice(offset, end).some(d => /\[tr_ev_[0-9a-f]{16}\]/.test(d.summary)))
      lines.push('若当前有本人私聊阅信权限，可用 qq_get_context_snapshot 的 episode 查原话。mode=sources，draftRef 内填同一份的 draft_id、expected_review、trace_id（原稿方括号内的一条原迹号，不带括号）。查阅不会替你选择。');
    lines.push('采纳用 adopt（可以带改写过的 summary），放弃用 dismiss。请一起带上所选的 draft_id 和 expected_review，也可以暂不处理。');
    const next = end < drafts.length && sign(end);
    if (next) lines.push('【尚未读完】用 list 加 read_cursor=' + next);
    return { ok: true, text: lines.join('\n'), ...(next && { read_cursor: next }) };
  }
  if (!String(draft_id ?? '').trim()) return { ok: false, text: '要给草案 id（gd_…，list 里有）。' };
  const selected = { now, revision, expectedReview: expected_review };
  if (act === 'adopt') return adoptDraft(memoryDir, draft_id, { summary, why, ...selected });
  return dismissDraft(memoryDir, draft_id, selected);
}

/**
 * 独处 / 主动机会时的轻提醒（2026-12-12）：只报「还有几份草案等着」，绝不把草案正文注入提示词（守住规则 3 / G10）。
 * 现场调用 listDrafts 过可见性闸门与过期过滤；0 份返回 null。
 * @returns {{count:number, key:string, text:string} | null}
 */
export function pendingDraftsCue(memoryDir, { now = Date.now() } = {}) {
  if (!memoryDir) return null;
  const drafts = listDrafts(memoryDir, { now });
  if (!drafts.length) return null;
  const key = drafts.map((d) => d.draft_id).sort().join(',');
  return {
    count: drafts.length,
    key,
    text: `【整理草案】安静下来时替你起草了 ${drafts.length} 份第三人称整理草稿（不是你的记忆，采不采纳全由你，到期自动清理；想看用 memory_draft list）。`,
  };
}
