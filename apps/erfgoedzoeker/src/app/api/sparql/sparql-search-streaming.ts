import { KeysHttp } from '@comunica/context-entries';
import type { QueryEngine } from '@comunica/query-sparql';
import type { FederationMember } from '@erfgoedzoeker/config-schema';
import { DataFactory } from 'rdf-data-factory';
import { termToString } from 'rdf-string-ttl';
import type { Bindings } from '@comunica/types';
import type { SearchResponse } from '../../search/types/search-response';
import { toLinkedIds, toSearchResponseFromBindings } from './sparql-normalize';
import {
  fillTemplate,
  LINKED_FIELDS_TEMPLATE,
  MATCH_FIELDS_TEMPLATE,
  MATCH_TEMPLATE,
  RECORD_FIELDS_TEMPLATE,
} from './sparql-templates';
import { buildTextSearchPattern } from './sparql-text-search';

const DF = new DataFactory();

/**
 * How a search fetches record fields. 'ids': the match query returns IRIs and each page fetches
 * its fields. 'bindings': the match query returns the fields along with the IRIs.
 */
export type SparqlSearchStrategy = 'ids' | 'bindings';

export interface SparqlSearchParams {
  searchTerm: string | undefined;
  strategy: SparqlSearchStrategy;
  page: number;
  perPage: number;
  preferredLanguage: string;
}

export interface SparqlSearchResult {
  response: SearchResponse;
  matchMs: number;
  fieldsMs: number;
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

/**
 * Ensures one stream is re-used across pages of search results to retain order
 */
export class SparqlMatchSession {
  /** Matched record IRIs in arrival order. */
  private readonly ids = new Set<string>();
  /** Field rows per record IRI, only filled with the 'bindings' strategy. */
  private readonly rowsById = new Map<string, Bindings[]>();

  private readonly changed = new Set<() => void>();
  private readonly controller = new AbortController();

  private readonly queryPromise: Promise<string>;

  /** Number of running pausedWhile() calls; the stream is read only while this is 0. */
  private pauseCount = 0;

  private error?: Error;
  complete = false;

  constructor(
    readonly strategy: SparqlSearchStrategy,
    engine: QueryEngine,
    sources: FederationMember[],
    readonly searchTerm: string | undefined,
  ) {
    this.queryPromise = this.constructTemplate(
      searchTerm,
      SEARCH_STRATEGIES[strategy].matchTemplate,
    );
    void this.consume(engine, sources);
  }


  get totalItems(): number {
    return this.ids.size;
  }

  get failed(): boolean {
    return this.error !== undefined;
  }

  abort(): void {
    this.controller.abort();
  }
  async constructTemplate(searchTerm: string | undefined, template: string): Promise<string> {
    return fillTemplate(template, {
      textSearch: await buildTextSearchPattern(searchTerm),
      limit: '',
      offset: '',
    });
  }

  /** Waits until the page's records have arrived and returns their IRIs in arrival order. */
  async page(
    page: number,
    perPage: number,
    signal: AbortSignal,
  ): Promise<string[]> {
    await this.wait(
      () => this.ids.size >= page * perPage || this.complete,
      signal,
    );
    return this.pageIds(page, perPage);
  }

  /**
   * Waits until the record after the page has started arriving and returns the page's IRIs and field rows.
   * A record's rows can arrive spread over the stream, so rows arriving later are missing from the page.
   */
  async pageBindings(
    page: number,
    perPage: number,
    signal: AbortSignal,
  ): Promise<{ ids: string[]; rows: Bindings[] }> {
    await this.wait(
      () => this.ids.size > page * perPage || this.complete,
      signal,
    );
    const ids = this.pageIds(page, perPage);
    return { ids, rows: ids.flatMap((id) => this.rowsById.get(id) ?? []) };
  }

  /**
   * Stops reading the match stream while `work` runs, so it doesn't compete for the CPU.
   * Comunica keeps filling its internal buffer and finishes HTTP requests already in flight.
   */
  async pausedWhile<T>(work: () => Promise<T>): Promise<T> {
    this.pauseCount++;
    try {
      return await work();
    } finally {
      this.pauseCount--;
      this.notify();
    }
  }

  private pageIds(page: number, perPage: number): string[] {
    return [...this.ids].slice((page - 1) * perPage, page * perPage);
  }

  async finish(signal: AbortSignal): Promise<void> {
    await this.wait(() => this.complete, signal);
  }

  private async consume(
    engine: QueryEngine,
    sources: FederationMember[],
  ): Promise<void> {
    const signal = this.controller.signal;
    try {
      const query = await this.queryPromise;
      signal.throwIfAborted();
      const stream = await engine.queryBindings(query, {
        sources,
        [KeysHttp.httpAbortSignal.name]: signal,
      });
      const stop = () => stream.destroy();
      signal.addEventListener('abort', stop, { once: true });
      try {
        signal.throwIfAborted();
        for await (const row of stream) {
          if (this.pauseCount > 0) {
            await this.wait(() => this.pauseCount === 0, signal);
          }
          signal.throwIfAborted();
          const id = row.get('s');
          if (id?.termType !== 'NamedNode') {
            continue;
          }
          if (this.strategy === 'bindings') {
            const rows = this.rowsById.get(id.value) ?? [];
            rows.push(row);
            this.rowsById.set(id.value, rows);
          }
          if (!this.ids.has(id.value)) {
            this.ids.add(id.value);
            this.notify();
          }
        }
        signal.throwIfAborted();
        this.complete = true;
      } finally {
        signal.removeEventListener('abort', stop);
        stream.destroy();
      }
    } catch (error) {
      this.error = error instanceof Error ? error : new Error(String(error));
      if (!signal.aborted) {
        console.error('SPARQL match stream failed', error);
      }
    } finally {
      // Final notify call with this.complete = true. This will make
      // ready() return true thus remove the wait listeners
      this.notify();
    }
  }

  private wait(ready: () => boolean, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const check = () => {
        // If check is called and no updates yet, do nothing
        if (!signal.aborted && !this.error && !ready()) {
          return;
        }
        // Check will complete so remove changed listener
        this.changed.delete(check);
        signal.removeEventListener('abort', check);
        if (signal.aborted) {
          reject(signal.reason);
        }
        else if (this.error) {
          reject(this.error);
        }
        else {
          resolve();
        }
      };
      // Add this wait call to changed listeners
      this.changed.add(check);
      signal.addEventListener('abort', check, { once: true });
      check();
    });
  }

  private notify(): void {
    for (const listener of this.changed) {
      listener();
    }
  }
}

/** Runs a template with {{ids}} filled with the given IRIs; returns no rows without IRIs. */
function lookupByIds(
  engine: QueryEngine,
  sources: FederationMember[],
  template: string,
  ids: string[],
  signal: AbortSignal,
): Promise<Bindings[]> {
  if (ids.length === 0) {
    return Promise.resolve([]);
  }
  const query = fillTemplate(template, {
    ids: ids.map((id) => termToString(DF.namedNode(id))).join(' '),
  });
  return runQuery(engine, query, sources, signal);
}

/** Yields the result, then yields it again with the exact total once the match stream ends. */
async function* withExactTotal(
  result: SparqlSearchResult,
  matches: SparqlMatchSession,
  signal: AbortSignal,
): AsyncGenerator<SparqlSearchResult> {
  result.response.partOf.totalItemsExact = matches.complete;
  yield result;
  if (result.response.partOf.totalItemsExact) {
    return;
  }
  await matches.finish(signal);
  yield {
    ...result,
    response: {
      ...result.response,
      partOf: {
        ...result.response.partOf,
        totalItems: matches.totalItems,
        totalItemsExact: true,
      },
    },
  };
}

/**
 * Produces a page from a session with the 'bindings' strategy, whose rows already hold the record fields,
 * then updates it with the exact number of matches when the query finishes.
 */
export async function* searchCompleteSparqlStreaming(
  engine: QueryEngine,
  sources: FederationMember[],
  params: SparqlSearchParams,
  signal: AbortSignal,
  matches: SparqlMatchSession,
): AsyncGenerator<SparqlSearchResult> {
  const { page, perPage, preferredLanguage } = params;
  const matchStart = performance.now();
  const { ids: pageIds, rows } = await matches.pageBindings(page, perPage, signal);
  const matchMs = Math.round(performance.now() - matchStart);

  const fieldsStart = performance.now();
  const linkedBindings = await matches.pausedWhile(() =>
    lookupByIds(
      engine,
      sources,
      LINKED_FIELDS_TEMPLATE,
      toLinkedIds(rows),
      signal,
    ),
  );
  const fieldsMs = Math.round(performance.now() - fieldsStart);
  const response = toSearchResponseFromBindings(rows, {
    page,
    perPage,
    linkedBindings,
    order: pageIds,
    totalItems: matches.totalItems,
    preferredLanguage,
  });
  yield* withExactTotal({ response, matchMs, fieldsMs }, matches, signal);
}

/**
 * Produces a page from a session with the 'ids' strategy by fetching the page's fields,
 * then updates it with the exact number of matches when the query finishes.
 */
export async function* searchSparqlStreaming(
  engine: QueryEngine,
  sources: FederationMember[],
  params: SparqlSearchParams,
  signal: AbortSignal,
  matches: SparqlMatchSession,
): AsyncGenerator<SparqlSearchResult> {
  const { page, perPage, preferredLanguage } = params;
  const matchStart = performance.now();
  const pageIds = await matches.page(page, perPage, signal);
  const matchMs = Math.round(performance.now() - matchStart);

  const fieldsStart = performance.now();
  const { fields, linkedBindings } = await matches.pausedWhile(async () => {
    const fields = await lookupByIds(
      engine,
      sources,
      RECORD_FIELDS_TEMPLATE,
      pageIds,
      signal,
    );
    const linkedBindings = await lookupByIds(
      engine,
      sources,
      LINKED_FIELDS_TEMPLATE,
      toLinkedIds(fields),
      signal,
    );
    return { fields, linkedBindings };
  });
  const fieldsMs = Math.round(performance.now() - fieldsStart);
  const response = toSearchResponseFromBindings(fields, {
    page,
    perPage,
    linkedBindings,
    order: pageIds,
    totalItems: matches.totalItems,
    preferredLanguage,
  });
  yield* withExactTotal({ response, matchMs, fieldsMs }, matches, signal);
}

/**
 * The match template and page producer of each strategy, which only work together:
 * MATCH_TEMPLATE returns ?field ?text, MATCH_FIELDS_TEMPLATE returns ?p ?o.
 */
export const SEARCH_STRATEGIES: Record<
  SparqlSearchStrategy,
  {
    matchTemplate: string;
    producePages: typeof searchSparqlStreaming;
  }
> = {
  ids: { matchTemplate: MATCH_TEMPLATE, producePages: searchSparqlStreaming },
  bindings: {
    matchTemplate: MATCH_FIELDS_TEMPLATE,
    producePages: searchCompleteSparqlStreaming,
  },
};
