import { DataFactory } from 'rdf-data-factory';
import { termToString } from 'rdf-string-ttl';
import { nld, removeStopwords } from 'stopword';
// import { loadLanguage } from '@hg0428/diverse-lemmas';
import { dutch } from 'multilingual-stemmer';
const DF = new DataFactory();
// Built in dutch segmenter
const dutchSegmenter = new Intl.Segmenter('nl', { granularity: 'word' });
// Cache the loaded Dutch dictionary in memory so it only loads once
// let dutchLemmatizer: ReturnType<typeof loadLanguage> | null = loadLanguage('nl');

/**
 * Splits a search string into unique lowercase words, dropping punctuation and stopwords:
 * "Terrines van de Sphinx" → ["terrines", "sphinx"].
 */
export function toSearchWords(searchTerm: string | undefined): string[] {
  if (!searchTerm) {
    return [];
  }
  const words = searchTerm
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  // nld contains the dutch stopwords
  return [...new Set(removeStopwords(words, nld))];
}

export function toWords(searchTerm: string | undefined): string[] {
  if (!searchTerm){
    return []
  }
  const words = Array.from(dutchSegmenter.segment(searchTerm.toLowerCase()))
    .filter((segment) => segment.isWordLike)
    .map((segment) => segment.segment);
  return [...new Set(removeStopwords(words, nld))];
}

/**
 * Lemmatizes words using typescript wrapper around python dictionaries. This uses 
 * a package that's not really maintained. Other options are to create a micro-service
 * in python, as the python ecosystem has proper support for dutch NLP.
 * Unused for now, this would need to be a added search term with OR in query as
 * we want both exact match and lemmatized match.
 * @param word Lowercase word to be lemmatized
 * @returns lemmatized words array
 */
// export async function lemmatizeSearchWord(searchWord: string): Promise<string>{
//   await dutchLemmatizer;
//   return dutchLemmatizer.lemmatizeWord(searchWord);
// }


export function stemSearchWord(word: string): string{
  return dutch(word);
}


/**
 * Creates the words we will search for in SPARQL query. Currently async
 * to optionally support lemmatization, however it currently would require
 * a micro-service connecting to python so its commented out.
 * @param searchTerm 
 * @param mode 
 * @returns 
 */
export async function toSearchForms(searchTerm: string | undefined,
  mode: 'stem' = 'stem'): Promise<string[]> {
  return [...new Set(await Promise.all(toSearchWords(searchTerm).map(
    async (term) => {
      if (mode === 'stem'){
        return stemSearchWord(term);
      }
      // else if (mode === 'lemmatize'){
      //   return await lemmatizeSearchWord(term);
      // }
      else{
        throw Error(`Invalid mode in toSearchForms: ${mode}`)
      }
    }
  )))];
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
export async function buildTextSearchPattern(
  searchTerm: string | undefined,
  fields: SearchableField[] = defaultSearchableFields,
): Promise<string> {
  const forms = await toSearchForms(searchTerm);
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


/**
 * What value the text search is executed on. If path contains more than one predicate
 * it will follow it's path to find the text field. For example, creator -> name of creator.
 * Weight can be used to rank importance of matches in fields
 */
export interface SearchableField {
  path: string[];
  weight: number;
}

export const defaultSearchableFields: SearchableField[] = [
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
