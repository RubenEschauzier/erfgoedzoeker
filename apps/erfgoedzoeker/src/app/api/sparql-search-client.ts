import { FederationMember } from '@erfgoedzoeker/config-schema';
import type { SparqlSearchParams, SparqlSearchResult } from './sparql-search';

export type SparqlWorkerRequest =
  | { type: 'init'; sources: FederationMember[] }
  | { type: 'search'; id: number; params: SparqlSearchParams }
  | { type: 'cancel'; id: number };

export type SparqlWorkerReply =
  { id: number; result: SparqlSearchResult } | { id: number; error: string };

/** Runs SPARQL searches in a Web Worker, so Comunica's parsing and joining don't block the UI. */
export class SparqlSearchClient {
  private readonly worker = new Worker(
    new URL('./sparql-search.worker', import.meta.url),
    {
      type: 'module',
    },
  );
  private readonly pending = new Map<
    number,
    (reply: SparqlWorkerReply) => void
  >();
  private nextId = 0;

  constructor(sources: FederationMember[]) {
    this.worker.onmessage = ({ data }: MessageEvent<SparqlWorkerReply>) =>
      this.pending.get(data.id)?.(data);
    this.send({ type: 'init', sources });
  }

  /** Aborting the signal cancels the search in the worker and rejects with the abort reason. */
  search(
    params: SparqlSearchParams,
    signal: AbortSignal,
  ): Promise<SparqlSearchResult> {
    const id = this.nextId++;

    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);

      const cancel = () => {
        this.pending.delete(id);
        this.send({ type: 'cancel', id });
        reject(signal.reason);
      };
      this.pending.set(id, (reply) => {
        this.pending.delete(id);
        signal.removeEventListener('abort', cancel);
        if ('error' in reply) reject(new Error(reply.error));
        else resolve(reply.result);
      });
      signal.addEventListener('abort', cancel, { once: true });
      this.send({ type: 'search', id, params });
    });
  }

  private send(request: SparqlWorkerRequest): void {
    this.worker.postMessage(request);
  }
}
