// Must run before Comunica's dependencies load.
import '../worker-global';

import { QueryEngine } from '@comunica/query-sparql';
import { FederationMember } from '@erfgoedzoeker/config-schema';
import type {
  SparqlWorkerReply,
  SparqlWorkerRequest,
} from './sparql-search-client';
import {
  runQuery,
  SparqlMatchSession,
  searchSparqlStreaming,
  type SparqlSearchParams,
  searchCompleteSparqlStreaming,
} from './sparql-search-streaming';
import { MATCH_FIELDS_TEMPLATE, MATCH_TEMPLATE } from './sparql-templates';


// Typed as Worker: same postMessage/onmessage API as the worker scope (the app tsconfig has no webworker lib).
const scope = self as unknown as Worker;
const engine = new QueryEngine();
const running = new Map<number, AbortController>();

// Template used to find the entries on the page.
const queryTemplate = MATCH_FIELDS_TEMPLATE;
const mode: 'bindings' | 'ids' = 'bindings';
// Switch to two-stage query
// const queryTemplate = MATCH_TEMPLATE;
// const mode: 'bindings' | 'ids' = 'ids';

let sources: FederationMember[] = [];
let warmedUp: Promise<unknown> = Promise.resolve();
let matches: SparqlMatchSession | undefined;

scope.onmessage = ({ data }: MessageEvent<SparqlWorkerRequest>) => {
  switch (data.type) {
    case 'init':
      matches?.abort();
      matches = undefined;
      sources = data.sources;
      warmedUp = warmUp();
      break;
    case 'search':
      void search(data.id, data.params, queryTemplate, mode);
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
 * Loads and caches the sources in Comunica before the first search
 * @returns Promise with query result, should only be awaited not consumed
 */
async function warmUp(): Promise<unknown> {
  const query = 'SELECT * WHERE { ?s ?p ?o } LIMIT 1';
  return runQuery(engine, query, sources, new AbortController().signal).catch(
    (error) => console.error('SPARQL warm-up failed', error),
  );
}

/**
 * Executes a search by streaming the result pages from federation
 * @param id The search session id by which replies are sent and handled
 * @param params The search params entered by the user
 */
async function search(id: number, params: SparqlSearchParams, 
  queryTemplate: string, mode: 'ids' | 'bindings'): Promise<void> {
  const controller = new AbortController();
  running.set(id, controller);
  try {
    await warmedUp;
    controller.signal.throwIfAborted();
      if (
        !matches ||
        matches.failed ||
        matches.searchTerm !== params.searchTerm
      ) {
        // If we failed our match query or a new search query is entered we restart 
        // the match session
        matches?.abort();
        matches = new SparqlMatchSession(queryTemplate, mode,
          engine, sources, params.searchTerm);
      }
      // Async consume the result stream to produce params.pageSize results at the
      // time
      if (mode === 'ids'){
        for await (const result of searchSparqlStreaming(
          engine,
          sources,
          params,
          controller.signal,
          matches,
        )) {
          controller.signal.throwIfAborted();
          reply({ type: 'result', id, result });
        }
      }
      else if (mode === 'bindings'){
        for await (const result of searchCompleteSparqlStreaming(
          engine,
          sources,
          params,
          controller.signal,
          matches,
        )) {
          controller.signal.throwIfAborted();
          reply({ type: 'result', id, result });
        }
      }
      else {
        throw new Error(`Invalid mode: ${mode}`);
      }
    reply({ type: 'complete', id });
  } catch (error) {
    if (!controller.signal.aborted) {
      console.error('SPARQL search failed', error);
      reply({ type: 'error', id, error: String(error) });
    }
  } finally {
    running.delete(id);
  }
}

function reply(message: SparqlWorkerReply): void {
  scope.postMessage(message);
}
