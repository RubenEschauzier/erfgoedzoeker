import type { Bindings } from '@comunica/types';
import type * as RDF from '@rdfjs/types';
import { termToString } from 'rdf-string';
import { uniqTerms } from 'rdf-terms';
import { MaybeMultiple } from '../../data-utils/value-normalization.util';
import { NodeModel } from '../../node/types/node.model';
import { SearchResponse } from '../../search/types/search-response';

/**
 * How query rows map onto NodeModel properties. A RECORD_FIELDS_TEMPLATE row holds one value:
 * `id`, `predicate`, `object`. A LINKED_FIELDS_TEMPLATE row holds one value of a linked
 * resource: `object`, `linkedPredicate`, `linkedObject`. Fields are recognised by predicate IRI.
 */
export interface SearchBindingsMapping {
  /** Variable holding the record IRI. Rows are grouped by this variable. */
  id: string;
  predicate: string;
  object: string;
  linkedPredicate: string;
  linkedObject: string;
  /** Predicate whose values become `type`, shortened to their local name (schema:VisualArtwork → "VisualArtwork"). */
  typePredicate: string;
  /** Predicates with literal values, e.g. { 'https://schema.org/name': 'name' }. */
  literals: Record<string, string>;
  /** Predicates linking to a resource, e.g. { 'https://schema.org/material': 'material' }. */
  references: Record<string, string>;
  /** Values of a linked resource, e.g. { 'https://schema.org/name': 'name' } → material: [{ id, name }]. */
  linkedFields: Record<string, string>;
}

const SCHEMA = 'https://schema.org/';

export const DEFAULT_SEARCH_BINDINGS_MAPPING: SearchBindingsMapping = {
  id: 's',
  predicate: 'p',
  object: 'o',
  linkedPredicate: 'linkedP',
  linkedObject: 'linkedO',
  typePredicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type',
  literals: {
    [`${SCHEMA}name`]: 'name',
    [`${SCHEMA}description`]: 'description',
    [`${SCHEMA}dateCreated`]: 'dateCreated',
  },
  references: {
    [`${SCHEMA}material`]: 'material',
    [`${SCHEMA}about`]: 'about',
    [`${SCHEMA}associatedMedia`]: 'associatedMedia',
  },
  linkedFields: {
    [`${SCHEMA}name`]: 'name',
    [`${SCHEMA}thumbnailUrl`]: 'thumbnailUrl',
  },
};

/** Values of linked resources: resource (as `termToString`) → field → values. */
type LinkedFields = Map<string, Map<string, RDF.Term[]>>;

/**
 * Collects all terms of one record across its rows. Duplicates are kept here
 * and removed with `uniqTerms` when the NodeModel is built.
 */
interface RecordAccumulator {
  id: string;
  types: RDF.Term[];
  literals: Map<string, RDF.Literal[]>;
  /** Per property, the referenced terms keyed by `termToString`. */
  references: Map<string, Map<string, RDF.Term>>;
}

/**
 * Translates the rows of RECORD_FIELDS_TEMPLATE (and LINKED_FIELDS_TEMPLATE) into a SearchResponse.
 *
 * A record spans several rows (one per value), so rows are grouped by the id variable.
 *
 * @param page 1-based page number, as used by the rest of the app.
 * @param linkedBindings Rows with names/thumbnails of linked resources (see toLinkedIds).
 * @param order Record IRIs in the order to show them (e.g. a page of SparqlMatchSession). Records not in
 *   it are left out. When omitted, records keep the order in which they first appear.
 * @param totalItems Total number of matching records, e.g. from MATCH_TEMPLATE.
 *   When omitted, it is estimated: a full page implies there is at least one more record.
 */
export function toSearchResponseFromBindings(
  bindings: Bindings[],
  options: {
    page: number;
    perPage: number;
    preferredLanguage: string;
    linkedBindings?: Bindings[];
    order?: string[];
    totalItems?: number;
    mapping?: SearchBindingsMapping;
  },
): SearchResponse {
  const { page, perPage, preferredLanguage } = options;
  const mapping = options.mapping ?? DEFAULT_SEARCH_BINDINGS_MAPPING;
  const startIndex = (page - 1) * perPage;

  const records = groupBindings(bindings, mapping);
  const linked = groupLinkedFields(options.linkedBindings ?? [], mapping);
  const byId = new Map(
    [...records.values()].map((record) => [record.id, record]),
  );
  const ordered = options.order
    ? options.order.flatMap((id) => byId.get(id) ?? [])
    : [...records.values()];
  const orderedItems = ordered.map((record) =>
    toNodeModel(record, linked, preferredLanguage),
  );

  const totalItems =
    options.totalItems ??
    startIndex + orderedItems.length + (orderedItems.length >= perPage ? 1 : 0);

  return {
    id: `sparql-search-page-${page}`,
    type: 'OrderedCollectionPage',
    partOf: {
      id: 'sparql-search',
      type: 'OrderedCollection',
      totalItems,
      facets: [],
    },
    startIndex,
    orderedItems,
  };
}

/** IRIs of the resources the records link to (material, about, ...), for LINKED_FIELDS_TEMPLATE. */
export function toLinkedIds(
  bindings: Bindings[],
  mapping: SearchBindingsMapping = DEFAULT_SEARCH_BINDINGS_MAPPING,
): string[] {
  const ids = bindings
    .filter(
      (row) => mapping.references[row.get(mapping.predicate)?.value ?? ''],
    )
    .map((row) => row.get(mapping.object))
    .filter((term) => term?.termType === 'NamedNode')
    .map((term) => term!.value);
  return [...new Set(ids)];
}

function groupLinkedFields(
  bindings: Bindings[],
  mapping: SearchBindingsMapping,
): LinkedFields {
  const linked: LinkedFields = new Map();
  for (const row of bindings) {
    const resource = row.get(mapping.object);
    const field =
      mapping.linkedFields[row.get(mapping.linkedPredicate)?.value ?? ''];
    const value = row.get(mapping.linkedObject);
    if (resource && field && value) {
      const fields = getOrCreate(
        linked,
        termToString(resource),
        () => new Map(),
      );
      getOrCreate(fields, field, (): RDF.Term[] => []).push(value);
    }
  }
  return linked;
}

function groupBindings(
  bindings: Bindings[],
  mapping: SearchBindingsMapping,
): Map<string, RecordAccumulator> {
  const records = new Map<string, RecordAccumulator>();

  for (const row of bindings) {
    const idTerm = row.get(mapping.id);
    if (!idTerm) {
      continue;
    }

    const key = termToString(idTerm);
    let record = records.get(key);
    if (!record) {
      record = {
        id: idTerm.value,
        types: [],
        literals: new Map(),
        references: new Map(),
      };
      records.set(key, record);
    }

    const predicate = row.get(mapping.predicate)?.value;
    const object = row.get(mapping.object);
    if (!predicate || !object) continue;

    if (predicate === mapping.typePredicate) {
      /**
       * TODO: This requires some form of mapping probably
       */
      record.types.push(object);
      continue;
    }

    const literalProperty = mapping.literals[predicate];
    if (literalProperty) {
      getOrCreate(record.literals, literalProperty, () => []).push(
        asLiteral(object),
      );
      continue;
    }

    const referenceProperty = mapping.references[predicate];
    if (referenceProperty) {
      const refs = getOrCreate(
        record.references,
        referenceProperty,
        () => new Map(),
      );
      refs.set(termToString(object), object);
    }
  }

  return records;
}

function toNodeModel(
  record: RecordAccumulator,
  linked: LinkedFields,
  preferredLanguage: string,
): NodeModel {
  const node: NodeModel = { id: record.id };

  if (record.types.length > 0) {
    node.type = unwrap([
      ...new Set(uniqTerms(record.types).map((t) => localName(t.value))),
    ]);
  }

  for (const [property, values] of record.literals) {
    node[property] = unwrap(
      pickPreferredLanguage(uniqTerms(values), preferredLanguage),
    );
  }

  for (const [property, refs] of record.references) {
    node[property] = [...refs.entries()].map(([key, term]) => {
      const ref: NodeModel = { id: term.value };
      for (const [field, values] of linked.get(key) ?? []) {
        ref[field] = unwrap(toStrings(uniqTerms(values), preferredLanguage));
      }
      return ref;
    });
  }

  return node;
}

/** Literals in the preferred language (see pickPreferredLanguage); IRIs as they are (e.g. a thumbnail URL). */
function toStrings(values: RDF.Term[], preferredLanguage: string): string[] {
  const literals = values.filter(
    (v): v is RDF.Literal => v.termType === 'Literal',
  );
  const others = values
    .filter((v) => v.termType !== 'Literal')
    .map((v) => v.value);
  return [
    ...(literals.length > 0
      ? pickPreferredLanguage(literals, preferredLanguage)
      : []),
    ...new Set(others),
  ];
}

/** Same rule as the GraphQL normalizer: the preferred language if present, else the first value's language. */
export function pickPreferredLanguage(
  values: RDF.Literal[],
  preferredLanguage: string,
): string[] {
  const language = values.some((v) => v.language === preferredLanguage)
    ? preferredLanguage
    : values[0].language;
  return [
    ...new Set(
      values.filter((v) => v.language === language).map((v) => v.value),
    ),
  ];
}

function asLiteral(term: RDF.Term): RDF.Literal {
  if (term.termType !== 'Literal') {
    throw new Error(`Got ${term.termType} in literal conversion`);
  }
  return term;
}

function getOrCreate<K, V>(map: Map<K, V>, key: K, create: () => V): V {
  let value = map.get(key);
  if (value === undefined) {
    value = create();
    map.set(key, value);
  }
  return value;
}

export function unwrap(values: string[]): MaybeMultiple<string> {
  return values.length === 1 ? values[0] : values;
}

/** https://schema.org/VisualArtwork → VisualArtwork */
export function localName(iri: string): string {
  return iri.split(/[#/]/).filter(Boolean).pop() ?? iri;
}
