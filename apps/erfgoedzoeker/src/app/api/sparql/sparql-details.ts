import { KeysHttp } from '@comunica/context-entries';
import type { QueryEngine } from '@comunica/query-sparql';
import type { FederationMember } from '@erfgoedzoeker/config-schema';
import type * as RDF from '@rdfjs/types';
import { DataFactory } from 'rdf-data-factory';
import { termToString } from 'rdf-string-ttl';
import type { NodeModel } from '../../node/types/node.model';
import { linkedIrisToFetch, toDetailNode } from './sparql-details-normalize';
import {
  DETAIL_FIELDS_TEMPLATE,
  DETAIL_LINKED_FIELDS_TEMPLATE,
  fillTemplate,
} from './sparql-templates';

const DF = new DataFactory();

/** Runs of DETAIL_LINKED_FIELDS_TEMPLATE: the record's linked resources, then the persons in its Roles. */
const LINKED_ROUNDS = 2;

export interface SparqlDetailsParams {
  id: string;
  preferredLanguage: string;
}

/**
 * The detail page node of one record: its fields (DETAIL_FIELDS_TEMPLATE), then the fields of the
 * resources it links to (DETAIL_LINKED_FIELDS_TEMPLATE), one round per level of nesting.
 * @returns undefined when no source has the record.
 */
export async function detailsSparql(
  engine: QueryEngine,
  sources: FederationMember[],
  params: SparqlDetailsParams,
  signal: AbortSignal,
): Promise<NodeModel | undefined> {
  const { id, preferredLanguage } = params;
  const startedAt = performance.now();

  const triples = await selectTriples(
    engine,
    fillTemplate(DETAIL_FIELDS_TEMPLATE, { id: termToString(DF.namedNode(id)) }),
    ['s', 'p', 'o'],
    sources,
    signal,
  );
  if (triples.length === 0) {
    console.log(`[details] ${id}: not found in ${Math.round(performance.now() - startedAt)} ms`);
    return undefined;
  }

  const fetched = new Set([id]);
  let next = linkedIrisToFetch(triples, fetched, true);
  for (let round = 0; round < LINKED_ROUNDS && next.length > 0; round++) {
    next.forEach((iri) => fetched.add(iri));
    const linked = await selectTriples(
      engine,
      fillTemplate(DETAIL_LINKED_FIELDS_TEMPLATE, {
        ids: next.map((iri) => termToString(DF.namedNode(iri))).join(' '),
      }),
      ['o', 'linkedP', 'linkedO'],
      sources,
      signal,
    );
    triples.push(...linked);
    next = linkedIrisToFetch(linked, fetched, false);
  }

  console.log(
    `[details] ${id}: ${triples.length} triples in ${Math.round(performance.now() - startedAt)} ms`,
  );
  return toDetailNode(id, triples, preferredLanguage);
}

/** Runs a SELECT query and reads its rows as triples, from the given subject, predicate and object variables. */
async function selectTriples(
  engine: QueryEngine,
  query: string,
  [s, p, o]: [string, string, string],
  sources: FederationMember[],
  signal: AbortSignal,
): Promise<RDF.Quad[]> {
  const stream = await engine.queryBindings(query, {
    sources,
    [KeysHttp.httpAbortSignal.name]: signal,
  });
  const triples: RDF.Quad[] = [];
  for await (const row of stream) {
    const subject = row.get(s);
    const predicate = row.get(p);
    const object = row.get(o);
    if (subject?.termType === 'NamedNode' && predicate?.termType === 'NamedNode' && object) {
      triples.push(DF.quad(subject, predicate, object as RDF.Quad_Object));
    }
  }
  return triples;
}
