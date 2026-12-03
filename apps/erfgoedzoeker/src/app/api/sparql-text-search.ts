import { DataFactory } from 'rdf-data-factory';
import { termToString } from 'rdf-string-ttl';
import { nld, removeStopwords } from 'stopword';

const DF = new DataFactory();

/**
 * Where a search word is looked for. `path` is a property path from the record: one step
 * searches the record's own value, two steps a linked resource's label (e.g. the name of
 * the creator). `weight` is how much a match in this field counts when ranking
 * (sparql-ranking.ts).
 */
export interface SearchableField {
  path: string[];
  weight: number;
}

export const SEARCHABLE_FIELDS: SearchableField[] = [
  { path: ['https://schema.org/name'], weight: 3 },
  { path: ['https://schema.org/description'], weight: 1 },
  {
    path: ['https://schema.org/creator', 'https://schema.org/name'],
    weight: 2,
  },
  {
    path: ['https://schema.org/material', 'https://schema.org/name'],
    weight: 2,
  },
];

/** Glue words that are dropped from the search ("de", "van", "met", ...). Dutch only for now. */
export const STOPWORDS: string[] = nld;

/**
 * Splits a search string into unique lowercase words, dropping punctuation and stopwords:
 * "Terrines van de Sphinx" → ["terrines", "sphinx"].
 */
export function toSearchWords(searchTerm: string | undefined): string[] {
  if (!searchTerm) return [];
  const words = searchTerm
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  return [...new Set(removeStopwords(words, STOPWORDS))];
}

/**
 * Very rough Dutch word form: strips a plural ending so the word-start match also finds
 * the other form ("terrines" → "terrine" matches "Terrine" and "terrines",
 * "kommen" → "kom", "molens" → "molen"). Stems shorter than 4 letters are left alone
 * ("molen" stays "molen", not "mol").
 */
export function toWordForm(word: string): string {
  let stem = word;
  if (stem.endsWith('en') && stem.length - 2 >= 4) {
    stem = stem.slice(0, -2);
  } else if (stem.endsWith('s') && stem.length - 1 >= 4) {
    stem = stem.slice(0, -1);
  } else {
    return stem;
  }
  // Undo consonant doubling: "komm" → "kom", "bell" stays when nothing was stripped.
  return /([^aeiou])\1$/.test(stem) ? stem.slice(0, -1) : stem;
}

/** The unique word forms that are searched for: toSearchWords + toWordForm. */
export function toSearchForms(searchTerm: string | undefined): string[] {
  return [...new Set(toSearchWords(searchTerm).map(toWordForm))];
}

/**
 * Generates the text search part of MATCH_TEMPLATE. A record matches if ANY word occurs
 * in ANY of the searchable fields (OR), so a word that occurs nowhere (e.g. "MF") doesn't
 * exclude a record. A word matches at the start of a word in the text ("kom" matches
 * "kommetje", not "decor"). Each field is a UNION branch with its own FILTER, so Comunica can
 * push the filter down to every endpoint. Every row binds ?text (the matching value) and
 * ?field (the index in `fields`), which the ranking uses. Returns '' when no words remain
 * (matches all records).
 */
export function buildTextSearchPattern(
  searchTerm: string | undefined,
  fields: SearchableField[] = SEARCHABLE_FIELDS,
): string {
  const forms = toSearchForms(searchTerm);
  if (forms.length === 0) return '';

  // Forms only contain letters and digits (see toSearchWords), so they are safe in a regex.
  const filter = forms
    .map((form) => {
      const wordStart = termToString(DF.literal(`(^|[^\\p{L}\\p{N}])${form}`));
      return `REGEX(STR(?text), ${wordStart}, "i")`;
    })
    .join(' || ');

  return fields
    .map(
      ({ path }, i) =>
        `{ ${toTriplePatterns(path, `?via${i}_`)} FILTER(${filter}) BIND(${i} AS ?field) }`,
    )
    .join('\n      UNION ');
}

/** ["creator", "name"] → "?s <creator> ?via0_1 . ?via0_1 <name> ?text ." */
function toTriplePatterns(path: string[], viaPrefix: string): string {
  return path
    .map((predicate, step) => {
      const subject = step === 0 ? '?s' : `${viaPrefix}${step}`;
      const object =
        step === path.length - 1 ? '?text' : `${viaPrefix}${step + 1}`;
      return `${subject} ${termToString(DF.namedNode(predicate))} ${object} .`;
    })
    .join(' ');
}
