// Must run before Comunica's dependencies load.
import './worker-global';

import { QueryEngine } from '@comunica/query-sparql';
import { FederationMember } from '@erfgoedzoeker/config-schema';
import {
  runQuery,
  searchSparql,
  type SparqlSearchParams,
} from './sparql-search';
import type {
  SparqlWorkerReply,
  SparqlWorkerRequest,
} from './sparql-search-client';

// Typed as Worker: same postMessage/onmessage API as the worker scope (the app tsconfig has no webworker lib).
const scope = self as unknown as Worker;
const engine = new QueryEngine();
const running = new Map<number, AbortController>();
let sources: FederationMember[] = [];
let warmedUp: Promise<unknown> = Promise.resolve();

scope.onmessage = ({ data }: MessageEvent<SparqlWorkerRequest>) => {
  switch (data.type) {
    case 'init':
      sources = data.sources;
      warmedUp = warmUp();
      break;
    case 'search':
      void search(data.id, data.params);
      break;
    case 'cancel':
      running.get(data.id)?.abort();
      break;
  }
};

/** Loads the sources (e.g. RDF dumps) before the first search arrives. */
function warmUp(): Promise<unknown> {
  const query = 'SELECT * WHERE { ?s ?p ?o } LIMIT 1';
  return runQuery(engine, query, sources, new AbortController().signal).catch(
    (error) => console.error('SPARQL warm-up failed', error),
  );
}

async function search(id: number, params: SparqlSearchParams): Promise<void> {
  const controller = new AbortController();
  running.set(id, controller);
  try {
    await warmedUp;
    reply({
      id,
      result: await searchSparql(engine, sources, params, controller.signal),
    });
  } catch (error) {
    if (!controller.signal.aborted) {
      console.error('SPARQL search failed', error);
      reply({ id, error: String(error) });
    }
  } finally {
    running.delete(id);
  }
}

function reply(message: SparqlWorkerReply): void {
  scope.postMessage(message);
}
