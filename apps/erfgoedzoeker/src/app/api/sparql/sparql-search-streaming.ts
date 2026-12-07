import { KeysHttp } from '@comunica/context-entries';
import type { QueryEngine } from '@comunica/query-sparql';
import type { FederationMember } from '@erfgoedzoeker/config-schema';
import { DataFactory } from 'rdf-data-factory';
import { termToString } from 'rdf-string-ttl';
import { toLinkedIds, toSearchResponseFromBindings } from './sparql-normalize';
import {
  runQuery,
  type SparqlSearchParams,
  type SparqlSearchResult,
} from './sparql-search';
import {
  fillTemplate,
  LINKED_FIELDS_TEMPLATE,
  MATCH_TEMPLATE,
  RECORD_FIELDS_TEMPLATE,
} from './sparql-templates';
import { buildTextSearchPattern } from './sparql-text-search';

const DF = new DataFactory();

/** Retains unique record IRIs in arrival order, sharing one match stream across pages. */
export class SparqlMatchSession {
  private readonly ids = new Set<string>();
  private readonly changed = new Set<() => void>();
  private readonly controller = new AbortController();
  private error?: Error;
  complete = false;

  constructor(
    engine: QueryEngine,
    sources: FederationMember[],
    readonly searchTerm: string | undefined,
  ) {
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

  async page(
    page: number,
    perPage: number,
    signal: AbortSignal,
  ): Promise<string[]> {
    await this.wait(
      () => this.ids.size >= page * perPage || this.complete,
      signal,
    );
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
      const query = fillTemplate(MATCH_TEMPLATE, {
        textSearch: await buildTextSearchPattern(this.searchTerm),
        limit: '',
        offset: '',
      });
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
          signal.throwIfAborted();
          const id = row.get('s');
          if (id?.termType === 'NamedNode' && !this.ids.has(id.value)) {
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
      if (!signal.aborted) console.error('SPARQL match stream failed', error);
    } finally {
      this.notify();
    }
  }

  private wait(ready: () => boolean, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const check = () => {
        if (!signal.aborted && !this.error && !ready()) return;
        this.changed.delete(check);
        signal.removeEventListener('abort', check);
        if (signal.aborted) reject(signal.reason);
        else if (this.error) reject(this.error);
        else resolve();
      };
      this.changed.add(check);
      signal.addEventListener('abort', check, { once: true });
      check();
    });
  }

  private notify(): void {
    for (const listener of this.changed) listener();
  }
}

/** Yields an early page, then the same page with its exact total when matching finishes. */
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

  const lookup = (template: string, ids: string[]) =>
    ids.length === 0
      ? Promise.resolve([])
      : runQuery(
          engine,
          fillTemplate(template, {
            ids: ids.map((id) => termToString(DF.namedNode(id))).join(' '),
          }),
          sources,
          signal,
        );

  const fieldsStart = performance.now();
  const fields = await lookup(RECORD_FIELDS_TEMPLATE, pageIds);
  const linkedBindings = await lookup(
    LINKED_FIELDS_TEMPLATE,
    toLinkedIds(fields),
  );
  const fieldsMs = Math.round(performance.now() - fieldsStart);
  const response = toSearchResponseFromBindings(fields, {
    page,
    perPage,
    linkedBindings,
    order: pageIds,
    totalItems: matches.totalItems,
    preferredLanguage,
  });
  response.partOf.totalItemsExact = matches.complete;
  yield { response, matchMs, fieldsMs };

  if (!response.partOf.totalItemsExact) {
    await matches.finish(signal);
    yield {
      response: {
        ...response,
        partOf: {
          ...response.partOf,
          totalItems: matches.totalItems,
          totalItemsExact: true,
        },
      },
      matchMs,
      fieldsMs,
    };
  }
}
