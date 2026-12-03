import { normalizeToFirst } from '../data-utils/value-normalization.util';
import { NodeModel } from '../node/types/node.model';
import { SearchResponse } from '../search/types/search-response';

/**
 * DEV-ONLY: compares one page of GraphQL search results with one page of SPARQL (Comunica)
 * results for the same query, matched on record id (both use the same record IRIs).
 */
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

function label(node: NodeModel): string {
  const name = normalizeToFirst<string>(node.name);
  return name ? `${name} <${node.id}>` : `<${node.id}>`;
}
