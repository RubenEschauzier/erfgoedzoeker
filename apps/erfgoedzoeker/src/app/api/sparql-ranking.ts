import type { Bindings } from '@comunica/types';
import { defaultSearchableFields, SearchableField } from './sparql/sparql-text-search';

/**
 * TODO: Probably delete this if limit and order by works
 * 
 * Ranks the records found by MATCH_TEMPLATE by relevance, as an approximation of the GraphQL
 * integration layer's relevance order (Elasticsearch). For each search word, a record scores
 *
 *   idf(word) × Σ over fields: field weight × how well the word matches in that field
 *
 * - Field weight: see SEARCHABLE_FIELDS (name counts more than description).
 *   Matching in several fields scores higher, as in GraphQL.
 * - Match quality: a whole word or a word form of it ("terrine" in "terrines") counts fully;
 *   the start of a longer word half; somewhere inside a word ("co" in "decor") only a little.
 *   GraphQL only matches whole words, so that last case is nearly ignored.
 * - idf: words that match few records count more than words that match many
 *   ("céramique" counts more than "co"), computed over the matching records.
 *
 * Records with the same score keep a fixed order (by IRI), so pages don't overlap.
 *
 * With `matchAllWords` (like GraphQL), a record must contain every searched word that occurs
 * in at least one matching record; words that occur nowhere ("MF") are ignored. Here a word
 * only counts as present when it is a whole word or the start of one (quality >= 0.5), as
 * GraphQL matches whole words. Without it, any word is enough.
 *
 * @param forms The searched word forms (toSearchForms).
 * @returns The record IRIs, most relevant first.
 */
export function rankMatches(
  bindings: Bindings[],
  forms: string[],
  options: { fields?: SearchableField[]; matchAllWords?: boolean } = {},
): string[] {
  const fields = options.fields ?? defaultSearchableFields;
  // Per record, per word: the best match quality per field.
  const records = new Map<string, Map<string, Map<number, number>>>();

  for (const row of bindings) {
    const id = row.get('s')?.value;
    if (!id) continue;
    const perWord = getOrCreate(records, id, () => new Map());

    const text = row.get('text')?.value;
    const field = Number(row.get('field')?.value);
    if (text === undefined || !Number.isInteger(field)) continue;

    const tokens = toTokens(text);
    for (const form of forms) {
      const quality = matchQuality(tokens, form);
      if (quality === 0) continue;
      const perField = getOrCreate(perWord, form, () => new Map());
      perField.set(field, Math.max(perField.get(field) ?? 0, quality));
    }
  }

  if (options.matchAllWords && forms.length > 0) {
    keepRecordsWithAllKnownWords(records, forms);
  }

  const total = records.size;
  const recordsPerWord = new Map(
    forms.map((form) => [form, [...records.values()].filter((w) => w.has(form)).length]),
  );
  const idf = (form: string) => Math.log(1 + total / Math.max(1, recordsPerWord.get(form) ?? 0));

  const scores = new Map<string, number>();
  for (const [id, perWord] of records) {
    let score = 0;
    for (const [form, perField] of perWord) {
      let wordScore = 0;
      for (const [field, quality] of perField) {
        wordScore += (fields[field]?.weight ?? 1) * quality;
      }
      score += idf(form) * wordScore;
    }
    scores.set(id, score);
  }

  return [...scores.keys()].sort(
    (a, b) => scores.get(b)! - scores.get(a)! || (a < b ? -1 : a > b ? 1 : 0),
  );
}

/** Removes records that miss a word (quality < 0.5) that at least one record has. */
function keepRecordsWithAllKnownWords(
  records: Map<string, Map<string, Map<number, number>>>,
  forms: string[],
): void {
  const has = (perWord: Map<string, Map<number, number>>, form: string) =>
    Math.max(0, ...(perWord.get(form)?.values() ?? [])) >= 0.5;
  const knownForms = forms.filter((form) =>
    [...records.values()].some((perWord) => has(perWord, form)),
  );
  for (const [id, perWord] of records) {
    if (knownForms.length === 0 || !knownForms.every((form) => has(perWord, form))) {
      records.delete(id);
    }
  }
}

function toTokens(text: string): string[] {
  return text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/** 1: (a form of) the word itself, 0.5: start of a longer word, 0.1: inside a word, 0: absent. */
function matchQuality(tokens: string[], form: string): number {
  let best = 0;
  for (const token of tokens) {
    if (token === form || (token.startsWith(form) && token.length - form.length <= 3)) {
      return 1;
    }
    if (token.startsWith(form)) best = Math.max(best, 0.5);
    else if (token.includes(form)) best = Math.max(best, 0.1);
  }
  return best;
}

function getOrCreate<K, V>(map: Map<K, V>, key: K, create: () => V): V {
  let value = map.get(key);
  if (value === undefined) {
    value = create();
    map.set(key, value);
  }
  return value;
}
