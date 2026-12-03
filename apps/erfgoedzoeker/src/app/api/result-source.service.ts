import { Injectable, signal } from '@angular/core';

/**
 * DEV-ONLY (sparql-federation pilot): which integration layer's search results are shown.
 * The other one still runs, for the side-by-side comparison in the console.
 * The choice is remembered per browser.
 */
export type ResultSource = 'graphql' | 'sparql';

const STORAGE_KEY = 'erfgoedzoeker.resultSource';

@Injectable({ providedIn: 'root' })
export class ResultSourceService {
  private readonly current = signal<ResultSource>(loadResultSource());
  readonly source = this.current.asReadonly();

  set(source: ResultSource): void {
    this.current.set(source);
    try {
      localStorage.setItem(STORAGE_KEY, source);
    } catch {
      // Storage unavailable (private window, blocked site data): only keep it for this session.
    }
  }
}

function loadResultSource(): ResultSource {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'sparql'
      ? 'sparql'
      : 'graphql';
  } catch {
    return 'graphql';
  }
}
