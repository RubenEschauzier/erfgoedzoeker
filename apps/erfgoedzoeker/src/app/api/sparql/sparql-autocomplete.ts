import { KeysHttp } from '@comunica/context-entries';
import type { QueryEngine } from '@comunica/query-sparql';
import type { Bindings } from '@comunica/types';
import type { FederationMember } from '@erfgoedzoeker/config-schema';
import { DataFactory } from 'rdf-data-factory';
import { termToString } from 'rdf-string-ttl';
import type { SearchResponse } from '../../search/types/search-response';
import { toSearchResponseFromBindings } from './sparql-normalize';
import { AUTOCOMPLETE_TEMPLATE, fillTemplate } from './sparql-templates';

const DF = new DataFactory();

export interface SparqlAutocompleteParams {
  searchTerm: string | undefined;
  page: number;
  perPage: number;
  preferredLanguage: string;
}

/**
 * Suggests DefinedTerms whose name starts with the search term, in arrival order.
 * Stops the query once the page and one more term have arrived, so short prefixes stay fast.
 */
export async function autocompleteSparql(
  engine: QueryEngine,
  sources: FederationMember[],
  params: SparqlAutocompleteParams,
  signal: AbortSignal,
): Promise<SearchResponse> {
  const { page, perPage, preferredLanguage } = params;
  const prefix = params.searchTerm?.trim().toLowerCase() ?? '';
  const startedAt = performance.now();
  const { ids, rows, firstRowMs } = prefix
    ? await collectDistinctSubjects(
        engine,
        fillTemplate(AUTOCOMPLETE_TEMPLATE, {
          prefix: termToString(DF.literal(prefix)),
        }),
        sources,
        page * perPage + 1,
        signal,
      )
    : { ids: [], rows: [], firstRowMs: undefined };
  console.log(
    `[autocomplete] "${prefix}": ${ids.length} terms in ${Math.round(performance.now() - startedAt)} ms` +
      ` (first row ${firstRowMs ?? '-'} ms)`,
  );

  return toSearchResponseFromBindings(rows, {
    page,
    perPage,
    preferredLanguage,
    order: ids.slice((page - 1) * perPage, page * perPage),
  });
}

/**
 * Reads ?s ?p ?o rows until `maxSubjects` distinct ?s have arrived, then cancels the query.
 * @returns The subject IRIs in arrival order, the rows read for them and when the first row arrived.
 */
async function collectDistinctSubjects(
  engine: QueryEngine,
  query: string,
  sources: FederationMember[],
  maxSubjects: number,
  signal: AbortSignal,
): Promise<{ ids: string[]; rows: Bindings[]; firstRowMs?: number }> {
  const startedAt = performance.now();
  const ids = new Set<string>();
  const rows: Bindings[] = [];
  let firstRowMs: number | undefined;
  const stream = await engine.queryBindings(query, {
    sources,
    [KeysHttp.httpAbortSignal.name]: signal,
  });
  try {
    for await (const row of stream) {
      signal.throwIfAborted();
      firstRowMs ??= Math.round(performance.now() - startedAt);
      const subject = row.get('s');
      if (subject?.termType !== 'NamedNode') {
        continue;
      }
      if (!ids.has(subject.value) && ids.size === maxSubjects) {
        break;
      }
      ids.add(subject.value);
      rows.push(row);
    }
    signal.throwIfAborted();
  } finally {
    stream.destroy();
  }
  return { ids: [...ids], rows, firstRowMs };
}
