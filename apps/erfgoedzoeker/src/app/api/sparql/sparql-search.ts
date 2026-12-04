import { KeysHttp } from '@comunica/context-entries';
import { QueryEngine } from '@comunica/query-sparql';
import type { Bindings } from '@comunica/types';
import { FederationMember } from '@erfgoedzoeker/config-schema';
import { DataFactory } from 'rdf-data-factory';
import { termToString } from 'rdf-string-ttl';
import { SearchResponse } from '../../search/types/search-response';
import { rankMatches } from '../sparql-ranking';
import { toLinkedIds, toSearchResponseFromBindings } from './sparql-normalize';
import {
  fillTemplate,
  LINKED_FIELDS_TEMPLATE,
  MATCH_TEMPLATE,
  RECORD_FIELDS_TEMPLATE,
} from './sparql-templates';
import { buildTextSearchPattern, toSearchForms } from './sparql-text-search';

const DF = new DataFactory();

export interface SparqlSearchParams {
  searchTerm: string | undefined;
  page: number;
  perPage: number;
  preferredLanguage: string;
}

export interface SparqlSearchResult {
  response: SearchResponse;
  matchMs: number;
  fieldsMs: number;
}

/** Finds and ranks all matching records, then fetches the fields of the requested page. */
export async function searchSparql(
  engine: QueryEngine,
  sources: FederationMember[],
  params: SparqlSearchParams,
  signal: AbortSignal,
): Promise<SparqlSearchResult> {
  const { searchTerm, page, perPage, preferredLanguage } = params;
  console.log(page)
  console.log(perPage)
  const query = (sparql: string) => runQuery(engine, sparql, sources, signal);

  const matchStart = performance.now();
//   console.log(    fillTemplate(MATCH_TEMPLATE, {
//       textSearch: await buildTextSearchPattern(searchTerm),
//       limit: `LIMIT ${perPage}`,
//       offset: `OFFSET ${(page - 1)*perPage}`,
//     }),
// )
  const matches = await query(
    fillTemplate(MATCH_TEMPLATE, {
      textSearch: await buildTextSearchPattern(searchTerm),
      limit: ``,
      offset: ``,
    }),
  );
  // Like GraphQL, every word must occur (words that occur nowhere are ignored).
  const ranked = rankMatches(matches, await toSearchForms(searchTerm), {
    matchAllWords: true,
  });
  const matchMs = Math.round(performance.now() - matchStart);

  const pageIds = ranked.slice((page - 1) * perPage, page * perPage);
  const fieldsStart = performance.now();
  const fields = await lookup(query, RECORD_FIELDS_TEMPLATE, pageIds);
  const linkedBindings = await lookup(
    query,
    LINKED_FIELDS_TEMPLATE,
    toLinkedIds(fields),
  );
  const fieldsMs = Math.round(performance.now() - fieldsStart);

  const response = toSearchResponseFromBindings(fields, {
    page,
    perPage,
    linkedBindings,
    order: pageIds,
    totalItems: ranked.length,
    preferredLanguage,
  });
  return { response, matchMs, fieldsMs };
}

/** Fills {{ids}} of a lookup template and runs it; no query when there are no IRIs. */
async function lookup(
  query: (sparql: string) => Promise<Bindings[]>,
  template: string,
  iris: string[],
): Promise<Bindings[]> {
  if (iris.length === 0) return [];
  const ids = iris.map((iri) => termToString(DF.namedNode(iri))).join(' ');
  return query(fillTemplate(template, { ids }));
}

/** Runs a query over all sources. Aborting the signal cancels its HTTP requests and stops the stream. */
export async function runQuery(
  engine: QueryEngine,
  query: string,
  sources: FederationMember[],
  signal: AbortSignal,
): Promise<Bindings[]> {
  const stream = await engine.queryBindings(query, {
    sources,
    [KeysHttp.httpAbortSignal.name]: signal,
  });
  signal.throwIfAborted();

  const stop = () => stream.destroy(signal.reason);
  signal.addEventListener('abort', stop, { once: true });
  try {
    return await stream.toArray();
  } finally {
    signal.removeEventListener('abort', stop);
  }
}
