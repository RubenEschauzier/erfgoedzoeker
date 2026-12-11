// Must run before Comunica's dependencies load.
import '../worker-global';

import { QueryEngine } from '@comunica/query-sparql';
import { FederationMember } from '@erfgoedzoeker/config-schema';
import { autocompleteSparql } from './sparql-autocomplete';
import {
  runQuery,
  SEARCH_STRATEGIES,
  SparqlMatchSession,
  type SparqlSearchParams,
  type SparqlSearchResult,
} from './sparql-search-streaming';
import type {
  SparqlOperation,
  SparqlOperations,
  SparqlRunRequest,
  SparqlWorkerReply,
  SparqlWorkerRequest,
} from './sparql-worker-client';
import { detailsSparql } from './sparql-details';

// Typed as Worker: same postMessage/onmessage API as the worker scope (the app tsconfig has no webworker lib).
const scope = self as unknown as Worker;
const engine = new QueryEngine();
const running = new Map<number, AbortController>();

let sources: FederationMember[] = [];
let warmedUp: Promise<unknown> = Promise.resolve();
let matches: SparqlMatchSession | undefined;

/** Each operation's handler, emitting its results for the given params. */
const operations: {
  [O in SparqlOperation]: (
    params: SparqlOperations[O]['params'],
    signal: AbortSignal,
  ) => AsyncIterable<SparqlOperations[O]['result']>;
} = {
  search,
  autocomplete: async function* (params, signal) {
    yield await autocompleteSparql(engine, sources, params, signal);
  },
  details: async function* (params, signal) {
    yield await detailsSparql(engine, sources, params, signal);
  },
};

scope.onmessage = ({ data }: MessageEvent<SparqlWorkerRequest>) => {
  switch (data.type) {
    case 'init':
      matches?.abort();
      matches = undefined;
      sources = data.sources;
      warmedUp = warmUp();
      break;
    case 'run':
      void run(data);
      break;
    case 'cancel':
      running.get(data.id)?.abort();
      break;
  }
};

// After startup, send ready message. This prevents race conditions where
// messages get swallowed due to the worker still starting-up.
scope.postMessage({ type: 'ready' } satisfies SparqlWorkerReply);

/**
 * Loads and caches the sources in Comunica before the first operation
 * @returns Promise with query result, should only be awaited not consumed
 */
async function warmUp(): Promise<unknown> {
  const query = 'SELECT * WHERE { ?s ?p ?o } LIMIT 1';
  return runQuery(engine, query, sources, new AbortController().signal).catch(
    (error) => console.error('SPARQL warm-up failed', error),
  );
}

/**
 * Runs an operation and replies with each result, then 'complete', or 'error' unless cancelled.
 * @param request The operation, its params and the id replies are sent with.
 */
async function run({ id, operation, params }: SparqlRunRequest): Promise<void> {
  const controller = new AbortController();
  running.set(id, controller);
  try {
    await warmedUp;
    controller.signal.throwIfAborted();
    const handler = operations[operation] as (
      params: SparqlRunRequest['params'],
      signal: AbortSignal,
    ) => AsyncIterable<SparqlOperations[SparqlOperation]['result']>;
    for await (const result of handler(params, controller.signal)) {
      controller.signal.throwIfAborted();
      reply({ type: 'result', id, result });
    }
    reply({ type: 'complete', id });
  } catch (error) {
    if (!controller.signal.aborted) {
      console.error(`SPARQL ${operation} failed`, error);
      reply({ type: 'error', id, error: String(error) });
    }
  } finally {
    running.delete(id);
  }
}

/**
 * Streams the result pages of a search from the federation. Restarts the match session when
 * the search term or strategy changed or it failed, otherwise reuses it for the next page.
 * @param params The search params entered by the user
 * @param signal Cancels this page, not the shared match session
 */
function search(
  params: SparqlSearchParams,
  signal: AbortSignal,
): AsyncIterable<SparqlSearchResult> {
  if (
    !matches ||
    matches.failed ||
    matches.searchTerm !== params.searchTerm ||
    matches.strategy !== params.strategy
  ) {
    matches?.abort();
    matches = new SparqlMatchSession(
      params.strategy,
      engine,
      sources,
      params.searchTerm,
    );
  }
  return SEARCH_STRATEGIES[params.strategy].producePages(
    engine,
    sources,
    params,
    signal,
    matches,
  );
}

function reply(message: SparqlWorkerReply): void {
  scope.postMessage(message);
}
