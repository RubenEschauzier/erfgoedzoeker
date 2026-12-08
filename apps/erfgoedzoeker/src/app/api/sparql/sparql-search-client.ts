import { FederationMember } from '@erfgoedzoeker/config-schema';
import { Observable } from 'rxjs';
import type { SparqlSearchParams, SparqlSearchResult } from './sparql-search-streaming';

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
          // WASM initialization uses top-level await, thus messages sent before this
          // handshake can arrive before the worker installs its message handler.
          this.send({ type: 'init', sources });
          this.ready = true;
          for (const [id, { params }] of this.pending) {
            this.send({ type: 'search', id, params });
          }
          break;
        case 'result':
        case 'complete':
        case 'error':
          this.pending.get(data.id)?.reply(data);
          break;
      }
    };
    this.worker.onerror = (event) => {
      const error = new Error(
        event.message || 'SPARQL worker failed to start or crashed',
      );
      console.error('SPARQL worker failed to start or crashed', event);
      this.workerError = error;
      for (const [id, { reply }] of this.pending) {
        reply({ type: 'error', id, error: error.message });
      }
      this.worker.terminate();
    };
  }

  /** Emits page-sized results; cancelling a page leaves the shared match stream intact. */
  search(
    params: SparqlSearchParams,
    signal: AbortSignal,
  ): Observable<SparqlSearchResult> {
    return new Observable((subscriber) => {
      const id = this.nextId++;
      if (signal.aborted) {
        subscriber.error(signal.reason);
        return;
      }
      if (this.workerError) {
        subscriber.error(this.workerError);
        return;
      }

      const cancel = () => {
        this.pending.delete(id);
        if (this.ready) {
          this.send({ type: 'cancel', id });
        }
        subscriber.error(signal.reason);
      };
      this.pending.set(id, {
        params,
        reply: (reply) => {
          switch (reply.type) {
            case 'error':
              subscriber.error(new Error(reply.error));
              break;
            case 'result':
              subscriber.next(reply.result);
              break;
            case 'complete':
              subscriber.complete();
              break;
          }
        },
      });
      signal.addEventListener('abort', cancel, { once: true });
      if (this.ready) {
        this.send({ type: 'search', id, params });
      }
      return () => {
        this.pending.delete(id);
        signal.removeEventListener('abort', cancel);
        if (this.ready && !this.workerError) {
          this.send({ type: 'cancel', id });
        }
      };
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
  | { type: 'complete'; id: number }
  | { type: 'error'; id: number; error: string };

export type SparqlWorkerReply = { type: 'ready' } | SparqlSearchReply;
