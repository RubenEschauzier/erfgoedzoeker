import { inject, Injectable, LOCALE_ID, Signal } from '@angular/core';
import { FederationMember } from '@erfgoedzoeker/config-schema';
import type { TypedDocumentNode } from '@graphql-typed-document-node/core';
import { GraphQLClient } from 'graphql-request';
import {
  defer,
  firstValueFrom,
  from,
  map,
  Observable,
  shareReplay,
  timeout,
} from 'rxjs';
import { ConfigService } from '../config/config.service';
import { NodeModel } from '../node/types/node.model';
import { ReferringNodesResponse } from '../search/types/referring-node';
import { SearchQuery } from '../search/types/search-query';
import { SearchResponse } from '../search/types/search-response';
import { ApiService } from './api.service';
import {
  mapCreativeWork,
  mapDataset,
  mapOccupation,
  mapOrganization,
  mapPerson,
  mapPlace,
  mapTerm,
  toCreativeWorkOrderBy,
  toCreativeWorkWhere,
  toFacets,
  toReferringNodesResponse,
  toSearchResponse,
  toSearchVariables,
} from './graphql-normalize';
import {
  NodeByIdDocument,
  NodeByIdQuery,
  NodeByIdQueryVariables,
  ReferringNodesDocument,
  ReferringNodesQuery,
  ReferringNodesQueryVariables,
  SearchCreativeWorksDocument,
  SearchCreativeWorksQuery,
  SearchCreativeWorksQueryVariables,
  SearchTermsDocument,
  SearchTermsQuery,
  SearchTermsQueryVariables,
} from './graphql/generated';
import {
  compareSearchResults,
  logSearchComparison,
  ResultSourceService,
} from './sparql/source-comparison.service';
import type {
  SparqlSearchResult,
  SparqlSearchStrategy,
} from './sparql/sparql-search-streaming';
import { SparqlWorkerClient } from './sparql/sparql-worker-client';

const SPARQL_TIMEOUT_MS = 30_000;
const SPARQL_SEARCH_STRATEGY: SparqlSearchStrategy = 'bindings';

@Injectable()
export class SparqlFederationApiService extends ApiService {
  private readonly configService = inject(ConfigService);
  private readonly federationMembers: Signal<FederationMember[]> =
    this.configService.federationMembers;
  private readonly endpointUrl: Signal<string> = this.configService.apiBaseUrl;
  private readonly preferredLanguage: string = inject(LOCALE_ID).split('-')[0];
  private readonly resultSource = inject(ResultSourceService);

  private sparql?: SparqlWorkerClient;

  private previousSparqlSearch?: AbortController;
  private previousSparqlAutocomplete?: AbortController;

  /**
   * Runs the search on GraphQL and SPARQL and shows the source chosen in the UI; both are logged
   * side by side. SPARQL doesn't support filters, facets or title/date sort yet.
   */
  search(query: SearchQuery): Observable<SearchResponse> {
    // TODO: Consider if we might want to search through other types as well (eg Place, Person, etc).
    return defer(() => {
      const graphql = this.graphqlSearch(query);
      const sparql = this.sparqlSearch(query);
      if (sparql) {
        this.logComparison(query, graphql, firstValueFrom(sparql));
      }
      const shown: Observable<{ response: SearchResponse }> =
        sparql && this.resultSource.source() === 'sparql'
          ? sparql
          : from(graphql);
      return shown.pipe(map(({ response }) => response));
    });
  }

  private async graphqlSearch(
    query: SearchQuery,
  ): Promise<{ response: SearchResponse; ms: number }> {
    const { page, perPage, searchTerm } = toSearchVariables(query);
    const where = query.filters
      ? toCreativeWorkWhere(query.filters)
      : undefined;
    const orderBy = toCreativeWorkOrderBy(query.sort);

    const startedAt = performance.now();
    const { creativeWorks } = await firstValueFrom(
      this.request<SearchCreativeWorksQuery, SearchCreativeWorksQueryVariables>(
        SearchCreativeWorksDocument,
        { query: searchTerm, page, perPage, where, orderBy },
      ),
    );
    const response = toSearchResponse(
      page,
      creativeWorks.pagination,
      creativeWorks.items,
      (item) => mapCreativeWork(item, this.preferredLanguage),
      toFacets(creativeWorks.facets, this.preferredLanguage),
    );
    return { response, ms: Math.round(performance.now() - startedAt) };
  }

  /**
   * Use SPARQL federation to answer the text search.
   * @param query The search query entered by the user
   * @returns The streamed pages, or undefined without federation members
   */
  private sparqlSearch(
    query: SearchQuery,
  ): Observable<SparqlSearchResult> | undefined {
    const client = this.sparqlClient();
    if (!client) {
      return undefined;
    }
    this.previousSparqlSearch?.abort();
    this.previousSparqlSearch = new AbortController();

    const { page, perPage, searchTerm } = toSearchVariables(query);
    return client
      .run(
        'search',
        {
          searchTerm,
          strategy: SPARQL_SEARCH_STRATEGY,
          page,
          perPage,
          preferredLanguage: this.preferredLanguage,
        },
        this.previousSparqlSearch.signal,
      )
      .pipe(
        timeout({ first: SPARQL_TIMEOUT_MS }),
        shareReplay({ bufferSize: 1, refCount: true }),
      );
  }

  private logComparison(
    query: SearchQuery,
    graphql: Promise<{ response: SearchResponse; ms: number }>,
    sparql: Promise<SparqlSearchResult>,
  ): void {
    Promise.all([graphql, sparql])
      .then(([g, s]) =>
        logSearchComparison(
          compareSearchResults(
            toSearchVariables(query).searchTerm,
            g.response,
            s.response,
            {
              graphqlMs: g.ms,
              sparqlMatchMs: s.matchMs,
              sparqlFieldsMs: s.fieldsMs,
            },
          ),
        ),
      )
      .catch(() => {
      });
  }

  /** Suggests terms from the source chosen in the UI, like search(). */
  autocomplete(query: SearchQuery): Observable<SearchResponse> {
    return defer(() =>
      this.resultSource.source() === 'sparql'
        ? (this.sparqlAutocomplete(query) ?? this.graphqlAutocomplete(query))
        : this.graphqlAutocomplete(query),
    );
  }

  /**
   * Suggests DefinedTerms whose name starts with the search term, from the SPARQL federation.
   * @param query The search query entered by the user
   * @returns The suggestions, or undefined without federation members
   */
  private sparqlAutocomplete(
    query: SearchQuery,
  ): Observable<SearchResponse> | undefined {
    const client = this.sparqlClient();
    if (!client) {
      return undefined;
    }
    this.previousSparqlAutocomplete?.abort();
    this.previousSparqlAutocomplete = new AbortController();

    const { page, perPage, searchTerm } = toSearchVariables(query);
    return client
      .run(
        'autocomplete',
        {
          searchTerm,
          page,
          perPage,
          preferredLanguage: this.preferredLanguage,
        },
        this.previousSparqlAutocomplete.signal,
      )
      .pipe(timeout({ first: SPARQL_TIMEOUT_MS }));
  }

  private graphqlAutocomplete(query: SearchQuery): Observable<SearchResponse> {
    const { page, perPage, searchTerm } = toSearchVariables(query);
    return this.request<SearchTermsQuery, SearchTermsQueryVariables>(
      SearchTermsDocument,
      { query: searchTerm, page, perPage },
    ).pipe(
      map(({ terms }) =>
        toSearchResponse(page, terms.pagination, terms.items, (item) =>
          mapTerm(item, this.preferredLanguage),
        ),
      ),
    );
  }

  /** The worker client, created on first use; undefined without federation members. */
  private sparqlClient(): SparqlWorkerClient | undefined {
    const sources = this.federationMembers();
    if (sources.length === 0) {
      return undefined;
    }
    this.sparql ??= new SparqlWorkerClient(sources);
    return this.sparql;
  }

  details(id: string): Observable<NodeModel> {
    return this.request<NodeByIdQuery, NodeByIdQueryVariables>(
      NodeByIdDocument,
      { id },
    ).pipe(
      map((data) => {
        const preferredLanguage = this.preferredLanguage;
        const creativeWork = data.creativeWorks.items[0];
        if (creativeWork)
          return mapCreativeWork(creativeWork, preferredLanguage);

        const dataset = data.datasets.items[0];
        if (dataset) return mapDataset(dataset, preferredLanguage);

        const occupation = data.occupations.items[0];
        if (occupation) return mapOccupation(occupation, preferredLanguage);

        const organization = data.organizations.items[0];
        if (organization)
          return mapOrganization(organization, preferredLanguage);

        const person = data.persons.items[0];
        if (person) return mapPerson(person, preferredLanguage);

        const place = data.places.items[0];
        if (place) return mapPlace(place, preferredLanguage);

        const term = data.terms.items[0];
        if (term) return mapTerm(term, preferredLanguage);

        throw new Error(`No node found with id: ${id}`);
      }),
    );
  }

  graphqlDetails(id: string){
    return this.request<NodeByIdQuery, NodeByIdQueryVariables>(
      NodeByIdDocument,
      { id },
    ).pipe(
      map((data) => {
        const preferredLanguage = this.preferredLanguage;
        const creativeWork = data.creativeWorks.items[0];
        if (creativeWork)
          return mapCreativeWork(creativeWork, preferredLanguage);

        const dataset = data.datasets.items[0];
        if (dataset) return mapDataset(dataset, preferredLanguage);

        const occupation = data.occupations.items[0];
        if (occupation) return mapOccupation(occupation, preferredLanguage);

        const organization = data.organizations.items[0];
        if (organization)
          return mapOrganization(organization, preferredLanguage);

        const person = data.persons.items[0];
        if (person) return mapPerson(person, preferredLanguage);

        const place = data.places.items[0];
        if (place) return mapPlace(place, preferredLanguage);

        const term = data.terms.items[0];
        if (term) return mapTerm(term, preferredLanguage);

        throw new Error(`No node found with id: ${id}`);
      }),
    );
  }

  referringNodes(
    id: string,
    page: number,
    perPage: number,
  ): Observable<ReferringNodesResponse> {
    return this.request<ReferringNodesQuery, ReferringNodesQueryVariables>(
      ReferringNodesDocument,
      { id, page, perPage },
    ).pipe(
      map((data) => toReferringNodesResponse(data, this.preferredLanguage)),
    );
  }

  private request<TData, TVariables extends object>(
    document: TypedDocumentNode<TData, TVariables>,
    variables: TVariables,
  ): Observable<TData> {
    const client = new GraphQLClient(this.endpointUrl(), {
      // TODO: Use preferred language here
      headers: { 'Accept-Language': 'nl' },
    }) as {
      request: (
        document: TypedDocumentNode<TData, TVariables>,
        variables: unknown, // graphql-request's overload resolution can't handle generic TVariables, so we use unknown and cast later
      ) => Promise<TData>;
    };

    return defer(() => client.request(document, variables));
  }
}
