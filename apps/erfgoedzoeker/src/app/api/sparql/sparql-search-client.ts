import { FederationMember } from '@erfgoedzoeker/config-schema';
import type { SparqlSearchParams, SparqlSearchResult } from './sparql-search';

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
    {
      params: SparqlSearchParams;
      reply: (reply: SparqlSearchReply) => void;
    }
  >();
  private nextId = 0;
  private ready = false;
  private workerError?: Error;

  constructor(sources: FederationMember[]) {
    this.worker.onmessage = ({ data }: MessageEvent<SparqlWorkerReply>) => {
      switch (data.type) {
        case 'ready':
          if (this.ready || this.workerError) {
            return;
          }
          // WASM initialization uses top-level await; messages sent before this
          // handshake can arrive before the worker installs its message handler.
          this.send({ type: 'init', sources });
          this.ready = true;
          for (const [id, { params }] of this.pending) {
            this.send({ type: 'search', id, params });
          }
          break;
        case 'result':
        case 'error':
          this.pending.get(data.id)?.reply(data);
          break;
      }
    };
    this.worker.onerror = (event) => {
      const error = new Error(event.message || 'SPARQL worker failed to start or crashed');
      console.error('SPARQL worker failed to start or crashed', event);
      this.workerError = error;
      for (const [id, { reply }] of this.pending) {
        reply({ type: 'error', id, error: error.message });
      }
      this.worker.terminate();
    };
  }

  /** Aborting the signal cancels the search in the worker and rejects with the abort reason. */
  search(
    params: SparqlSearchParams,
    signal: AbortSignal,
  ): Promise<SparqlSearchResult> {
    const id = this.nextId++;

    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      if (this.workerError) return reject(this.workerError);

      const cancel = () => {
        this.pending.delete(id);
        if (this.ready) {
          this.send({ type: 'cancel', id })
        };
        reject(signal.reason);
      };
      this.pending.set(id, {
        params,
        reply: (reply) => {
          this.pending.delete(id);
          signal.removeEventListener('abort', cancel);
          switch (reply.type) {
            case 'error':
              reject(new Error(reply.error));
              break;
            case 'result':
              resolve(reply.result);
              break;
          }
        },
      });
      signal.addEventListener('abort', cancel, { once: true });
      if (this.ready) {
        this.send({ type: 'search', id, params });
      }
    });
  }

  private send(request: SparqlWorkerRequest): void {
    this.worker.postMessage(request);
  }
}


export type SparqlWorkerRequest =
  | { type: 'init'; sources: FederationMember[] }
  | { type: 'search'; id: number; params: SparqlSearchParams }
  | { type: 'cancel'; id: number };

type SparqlSearchReply =
  | { type: 'result'; id: number; result: SparqlSearchResult }
  | { type: 'error'; id: number; error: string };

export type SparqlWorkerReply = { type: 'ready' } | SparqlSearchReply;
