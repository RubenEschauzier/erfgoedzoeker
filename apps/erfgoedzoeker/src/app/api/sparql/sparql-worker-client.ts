import { FederationMember } from '@erfgoedzoeker/config-schema';
import { Observable } from 'rxjs';
import type { SearchResponse } from '../../search/types/search-response';
import type { SparqlAutocompleteParams } from './sparql-autocomplete';
import type {
  SparqlSearchParams,
  SparqlSearchResult,
} from './sparql-search-streaming';
import type { NodeModel } from '../../node/types/node.model';
import type { SparqlDetailsParams } from './sparql-details';

/** Operations the worker runs: their params and the results they emit. */
export interface SparqlOperations {
  search: { params: SparqlSearchParams; result: SparqlSearchResult };
  autocomplete: { params: SparqlAutocompleteParams; result: SearchResponse };
  details: { params: SparqlDetailsParams; result: NodeModel | undefined };
}

export type SparqlOperation = keyof SparqlOperations;

/** Runs SPARQL operations in a Web Worker, so Comunica's parsing and joining don't block the UI. */
export class SparqlWorkerClient {
  private readonly worker = new Worker(
    new URL('./sparql.worker', import.meta.url),
    {
      type: 'module',
    },
  );
  private readonly pending = new Map<
    number,
    {
      request: SparqlRunRequest;
      reply: (reply: SparqlOperationReply) => void;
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
          for (const { request } of this.pending.values()) {
            this.send(request);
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

  /**
   * Runs an operation in the worker and emits its results; aborting or unsubscribing cancels it.
   * @param operation Which operation to run, e.g. 'search'.
   * @param params The operation's params.
   * @param signal Cancels the operation.
   */
  run<O extends SparqlOperation>(
    operation: O,
    params: SparqlOperations[O]['params'],
    signal: AbortSignal,
  ): Observable<SparqlOperations[O]['result']> {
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

      const request = { type: 'run', id, operation, params } as SparqlRunRequest;
      const cancel = () => {
        this.pending.delete(id);
        if (this.ready) {
          this.send({ type: 'cancel', id });
        }
        subscriber.error(signal.reason);
      };
      this.pending.set(id, {
        request,
        reply: (reply) => {
          switch (reply.type) {
            case 'error':
              subscriber.error(new Error(reply.error));
              break;
            case 'result':
              subscriber.next(reply.result as SparqlOperations[O]['result']);
              break;
            case 'complete':
              subscriber.complete();
              break;
          }
        },
      });
      signal.addEventListener('abort', cancel, { once: true });
      if (this.ready) {
        this.send(request);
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

/** A request to run one operation, with params matching the operation. */
export type SparqlRunRequest = {
  [O in SparqlOperation]: {
    type: 'run';
    id: number;
    operation: O;
    params: SparqlOperations[O]['params'];
  };
}[SparqlOperation];

export type SparqlWorkerRequest =
  | { type: 'init'; sources: FederationMember[] }
  | SparqlRunRequest
  | { type: 'cancel'; id: number };

type SparqlOperationReply =
  | {
      type: 'result';
      id: number;
      result: SparqlOperations[SparqlOperation]['result'];
    }
  | { type: 'complete'; id: number }
  | { type: 'error'; id: number; error: string };

export type SparqlWorkerReply = { type: 'ready' } | SparqlOperationReply;
