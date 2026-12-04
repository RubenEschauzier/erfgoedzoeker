import { Injectable, signal } from '@angular/core';
import { normalizeToFirst } from '../../data-utils/value-normalization.util';
import { NodeModel } from '../../node/types/node.model';
import { SearchResponse } from '../../search/types/search-response';

/**
 * Allows switching between which integration layer's results are shown.
 * Both run regardless of the switch, to allow side-by-side comparison in browser console.
 */
export type ResultSource = 'graphql' | 'sparql';

const STORAGE_KEY = 'erfgoedzoeker.resultSource';

@Injectable({ providedIn: 'root' })
export class ResultSourceService {
  private readonly current = signal<ResultSource>(loadResultSource());
  readonly source = this.current.asReadonly();

  set(source: ResultSource): void {
    this.current.set(source);
    try {
      localStorage.setItem(STORAGE_KEY, source);
    } catch {
    }
  }
}

function loadResultSource(): ResultSource {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'sparql'
      ? 'sparql'
      : 'graphql';
  } catch {
    return 'graphql';
  }
}



/**
 * Compares the results produced by graphql and sparql backends. For comparison purposes
 * during pilot only
 * @param searchTerm The string search term used for both queries
 * @param graphql Graphql response
 * @param sparql Sparql response
 * @param timings Time taken by each query execution
 * @returns The comparison data
 */

export function compareSearchResults(
  searchTerm: string | undefined,
  graphql: SearchResponse,
  sparql: SearchResponse,
  timings: { graphqlMs: number; sparqlMatchMs: number; sparqlFieldsMs: number },
): SearchComparison {
  const graphqlIds = new Set(graphql.orderedItems.map((n) => n.id));
  const sparqlIds = new Set(sparql.orderedItems.map((n) => n.id));
  const rows = Math.max(graphql.orderedItems.length, sparql.orderedItems.length);

  return {
    searchTerm,
    graphql: {
      totalItems: graphql.partOf.totalItems,
      pageSize: graphql.orderedItems.length,
      ms: timings.graphqlMs,
    },
    sparql: {
      totalItems: sparql.partOf.totalItems,
      pageSize: sparql.orderedItems.length,
      matchMs: timings.sparqlMatchMs,
      fieldsMs: timings.sparqlFieldsMs,
    },
    inBoth: [...graphqlIds].filter((id) => sparqlIds.has(id)),
    onlyGraphql: [...graphqlIds].filter((id) => !sparqlIds.has(id)),
    onlySparql: [...sparqlIds].filter((id) => !graphqlIds.has(id)),
    sideBySide: Array.from({ length: rows }, (_, i) => {
      const g = graphql.orderedItems[i];
      const s = sparql.orderedItems[i];
      return {
        graphql: g ? label(g) : '',
        graphqlInSparqlPage: g ? sparqlIds.has(g.id) : '',
        sparql: s ? label(s) : '',
        sparqlInGraphqlPage: s ? graphqlIds.has(s.id) : '',
      };
    }),
  };
}

function label(node: NodeModel): string {
  const name = normalizeToFirst<string>(node.name);
  return name ? `${name} <${node.id}>` : `<${node.id}>`;
}

export function logSearchComparison(comparison: SearchComparison): void {
  const { searchTerm, graphql, sparql, inBoth, onlyGraphql, onlySparql } = comparison;
  console.log(onlySparql)
  console.groupCollapsed(
    `[search comparison] "${searchTerm ?? ''}": GraphQL ${graphql.pageSize}/${graphql.totalItems} in ${graphql.ms} ms` +
      ` | SPARQL ${sparql.pageSize}/${sparql.totalItems} in ${sparql.matchMs + sparql.fieldsMs} ms` +
      ` (match+rank ${sparql.matchMs}, fields ${sparql.fieldsMs}) | overlap on page: ${inBoth.length}`,
  );
  console.table(comparison.sideBySide);
  console.log('In both pages:', inBoth);
  console.log('Only in GraphQL page:', onlyGraphql);
  console.log('Only in SPARQL page:', onlySparql);
  console.groupEnd();
}


export interface SearchComparison {
  searchTerm: string | undefined;
  graphql: { totalItems: number; pageSize: number; ms: number };
  sparql: { totalItems: number; pageSize: number; matchMs: number; fieldsMs: number };
  inBoth: string[];
  onlyGraphql: string[];
  onlySparql: string[];
  /** Rank-by-rank rows for console.table. */
  sideBySide: {
    graphql: string;
    graphqlInSparqlPage: boolean | '';
    sparql: string;
    sparqlInGraphqlPage: boolean | '';
  }[];
}
