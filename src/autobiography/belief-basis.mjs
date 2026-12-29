/**
 * A reading mark only links pages. Here the author explicitly chose every
 * required edition. Do not infer another edge from words, scores or order.
 * History and present usefulness are different from permission to read.
 */
const FORMAT = 'belief_basis_v1';
const COVER = '这一版须连同原依据一起核对，请用支持明确依据的读者。';
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function requireBasis(ok) {
  if (!ok) throw Error('无法核对这一版所需的依据');
}

// Old readers can encounter the outer row, never an ordinary active
// assertion or the dependent text. This is a compatibility cover, not
// encryption. The existing append chain seals both body and source list.
export function coverBelief(body, sources) {
  if (!sources) return body;
  const { id, section, version, previous_hash } = body;
  return { record_type: FORMAT, id, section, version, previous_hash,
    text: COVER, status: 'retired', basis_v1: { sources, body } };
}

export function selectableBelief(entry) {
  return entry?.status === 'active' && !entry.incomplete && !entry.cue_held &&
    !entry.why_origin && !entry.reconsider_if_origin &&
    (!entry.basis || entry.basis.status === 'current');
}

// Called only after verifying the row digest and the preceding digest of
// this id. A source must be physically earlier, exact and sealed. No
// ordering of the ids or caller-supplied timestamps can create a cycle.
export function uncoverBelief(data, link, item, items) {
  if (data.record_type !== FORMAT && !Object.hasOwn(data, 'basis_v1')) {
    requireBasis(!item.sources && !Object.hasOwn(data, 'based_on'));
    return data;
  }
  const { body, sources } = data.basis_v1 ?? {};
  requireBasis(link.sealed && body && body.section === 'beliefs' && /^bel_[a-f0-9]{12}$/.test(link.id) &&
    body.id === link.id && body.version === link.version && body.previous_hash === link.previous &&
    !('record_type' in body || 'basis_v1' in body || 'based_on' in body || 'note_hash' in body) &&
    same(data, coverBelief(body, sources)) && Array.isArray(sources) && sources.length > 0 && sources.length <= 4);
  if (item.sources) {
    // Amending an opinion does not give the writer a fresh grant to reuse
    // its old words without the sources. A new independent claim has a new id.
    requireBasis(same(item.sources, sources));
  } else {
    requireBasis(link.version === 1 || !item.hasOriginal);
    const seen = new Set();
    for (const ref of sources) {
      const { id, version, hash } = ref ?? {};
      const source = items.get(id);
      requireBasis(source?.sealed && id !== link.id && !seen.has(id) &&
        same(ref, { id, version, hash }) && Number.isSafeInteger(version) && version > 0 &&
        (version === source.versions.length ? hash === source.last : link.version > 1 &&
          typeof hash === 'string' && hash === source.editionHashes?.[version - 1]));
      seen.add(id);
    }
    item.sources = sources;
  }
  return body;
}

// The three outcomes are decided afresh on every read. The pass follows
// append order, not Map insertion order. No recursion, path expansion or
// writable cache. Only the exact edition governs reuse of its words.
export function projectBeliefBasis(items, ordered) {
  for (const { id, version } of ordered) {
    const { versions, sources } = items.get(id);
    const entry = versions[version - 1];
    if (!entry) continue;
    let changed = false, hidden = false;
    for (const ref of sources) {
      const chain = items.get(ref.id).versions;
      const source = chain[ref.version - 1];
      if (!source || source.incomplete || source.cue_held) { hidden = true; break; }
      if (ref.version !== chain.length || !selectableBelief(source)) changed = true;
    }
    if (hidden) {
      versions[version - 1] = null;
      continue;
    }
    if (entry.incomplete) {
      // The private receipt may replace a held quotation with a fresh
      // author draft. Do not identify any premise in the held response.
      if (entry.quote_held && changed) {
        entry.basis_pending = true;
        if (entry.status === 'active') entry.status = 'tentative';
      }
      continue;
    }
    entry.basis = { status: changed ? 'changed' : 'current', recorded_status: entry.status,
      ...(entry.question && { recorded_question: true }),
      sources: sources.map(({ id, version }) => ({ id, version })) };
    if (changed) {
      if (entry.status === 'active') entry.status = 'tentative';
      delete entry.question;
    }
  }
}
