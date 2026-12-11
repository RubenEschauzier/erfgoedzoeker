import type * as RDF from '@rdfjs/types';
import { NodeModel } from '../../node/types/node.model';
import { localName, pickPreferredLanguage, unwrap } from './sparql-normalize';

const SCHEMA = 'https://schema.org/';
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const FOAF_NAME = 'http://xmlns.com/foaf/0.1/name';
/** The encodingFormat of a IIIF manifest contains this, e.g. `application/ld+json;profile="http://iiif.io/api/presentation/3/context.json"`. */
const IIIF_PRESENTATION = 'http://iiif.io/api/presentation/';

/**
 * Predicates of linked resources whose IRI values are resources in turn, fetched and nested
 * (a Role's person, a QuantitativeValue's unit). Other IRI values, such as sameAs or
 * contentUrl, stay plain strings.
 */
const NESTED_LINKED_PREDICATES = new Set([
  `${SCHEMA}contributor`,
  `${SCHEMA}valueReference`,
  `${SCHEMA}unitCode`,
]);

/** How deep resources are nested below the record: record → Role → person. */
const MAX_DEPTH = 2;

type Value = string | NodeModel;

/**
 * IRIs that the next DETAIL_LINKED_FIELDS_TEMPLATE run must fetch, leaving out those in `fetched`.
 * @param triples Rows of the previous run: of DETAIL_FIELDS_TEMPLATE (`fromRecord`), whose IRI
 *   values are all linked resources, or of DETAIL_LINKED_FIELDS_TEMPLATE, of which only the
 *   values of NESTED_LINKED_PREDICATES are.
 */
export function linkedIrisToFetch(
  triples: RDF.Quad[],
  fetched: Set<string>,
  fromRecord: boolean,
): string[] {
  const iris = triples
    .filter(
      ({ predicate, object }) =>
        object.termType === 'NamedNode' &&
        (fromRecord
          ? predicate.value !== RDF_TYPE
          : NESTED_LINKED_PREDICATES.has(predicate.value)),
    )
    .map(({ object }) => object.value)
    .filter((iri) => !fetched.has(iri));
  return [...new Set(iris)];
}

/**
 * Builds the detail page NodeModel of record `id` from the triples of DETAIL_FIELDS_TEMPLATE and
 * DETAIL_LINKED_FIELDS_TEMPLATE, in the shape the GraphQL API gives: linked resources as nested
 * objects with their name, and size, identifier, contributor and iiifManifest as GraphQL shapes them.
 * @returns undefined when no triple has `id` as subject.
 */
export function toDetailNode(
  id: string,
  triples: RDF.Quad[],
  preferredLanguage: string,
): NodeModel | undefined {
  const bySubject = groupBySubject(triples);
  if (!bySubject.has(id)) {
    return undefined;
  }
  const node = buildNode(id, bySubject, preferredLanguage, 0);
  reshapeLikeGraphQl(node);
  return removeEmpty(node);
}

/** Subject IRI → predicate IRI → values. */
type TriplesBySubject = Map<string, Map<string, RDF.Term[]>>;

function groupBySubject(triples: RDF.Quad[]): TriplesBySubject {
  const bySubject: TriplesBySubject = new Map();
  for (const { subject, predicate, object } of triples) {
    let fields = bySubject.get(subject.value);
    if (!fields) {
      fields = new Map();
      bySubject.set(subject.value, fields);
    }
    let values = fields.get(predicate.value);
    if (!values) {
      values = [];
      fields.set(predicate.value, values);
    }
    if (!values.some((value) => value.equals(object))) {
      values.push(object);
    }
  }
  return bySubject;
}

/** The field a predicate fills: its local name, `type` for rdf:type and `name` for foaf:name. */
function fieldName(predicate: string): string {
  if (predicate === RDF_TYPE) return 'type';
  if (predicate === FOAF_NAME) return 'name';
  return localName(predicate);
}

function buildNode(
  id: string,
  bySubject: TriplesBySubject,
  preferredLanguage: string,
  depth: number,
): NodeModel {
  const node: NodeModel = { id };
  const fields = new Map<string, { literals: RDF.Literal[]; others: Value[] }>();

  for (const [predicate, terms] of bySubject.get(id) ?? []) {
    if (predicate === RDF_TYPE) {
      // Linked resources have no type in the GraphQL API either.
      if (depth === 0) {
        node.type = unwrap([...new Set(terms.map((t) => localName(t.value)))]);
      }
      continue;
    }

    const field = fieldName(predicate);
    let entry = fields.get(field);
    if (!entry) {
      entry = { literals: [], others: [] };
      fields.set(field, entry);
    }
    const nests = depth === 0 || NESTED_LINKED_PREDICATES.has(predicate);
    for (const term of terms) {
      if (term.termType === 'Literal') {
        entry.literals.push(term);
      } else if (term.termType === 'NamedNode') {
        entry.others.push(
          nests && depth < MAX_DEPTH
            ? buildNode(term.value, bySubject, preferredLanguage, depth + 1)
            : term.value,
        );
      }
    }
  }

  for (const [field, { literals, others }] of fields) {
    const strings =
      literals.length > 0
        ? pickPreferredLanguage(literals, preferredLanguage)
        : [];
    node[field] = others.some((value) => typeof value === 'object')
      ? [...strings, ...others]
      : unwrap([...strings, ...(others as string[])]);
  }
  return node;
}

/** Turns the fields the GraphQL API structures into its shapes (see the GraphQL fragments). */
function reshapeLikeGraphQl(node: NodeModel): void {
  if (node['size'] !== undefined) {
    node['size'] = asArray(node['size']).map(toQuantity);
  }
  if (node['identifier'] !== undefined) {
    node['identifier'] = asArray(node['identifier']).map((value) =>
      typeof value === 'string'
        ? { value }
        : { value: first(value['value']), propertyID: first(value['propertyID']) },
    );
  }
  if (node['contributor'] !== undefined) {
    node['contributor'] = asArray(node['contributor']).map(toContributorRole);
  }
  const manifest = asArray(node['associatedMedia']).find(
    (media): media is NodeModel =>
      typeof media === 'object' &&
      asArray(media['encodingFormat']).some(
        (format) => typeof format === 'string' && format.includes(IIIF_PRESENTATION),
      ),
  );
  if (manifest) {
    node['iiifManifest'] = manifest.id;
  }
}

/** A size statement ('74 cm hoog') or QuantitativeValue, as the size widget reads it. */
function toQuantity(value: Value): Record<string, unknown> {
  if (typeof value === 'string') {
    return { statement: value };
  }
  const number = Number(first(value['value']));
  return {
    value: Number.isFinite(number) ? number : undefined,
    unitText: first(value['unitText']),
    unitCode: toNamed(value['unitCode']),
    valueReference: toNamed(value['valueReference']),
    description: value['description'],
  };
}

/** A Role (roleName, contributor) as { role, contributor }; a person or organization without a Role as { contributor }. */
function toContributorRole(value: Value): Record<string, unknown> {
  if (typeof value === 'string') {
    return { contributor: { id: value } };
  }
  if (value['roleName'] === undefined && value['contributor'] === undefined) {
    return { contributor: value };
  }
  const person = asArray(value['contributor']).find(
    (contributor) => typeof contributor === 'object',
  );
  return { role: first(value['roleName']), contributor: person };
}

/** A term or plain label as { name }, as GraphQL gives unitCode and valueReference. */
function toNamed(value: unknown): unknown {
  const firstValue = first(value);
  return typeof firstValue === 'string' ? { name: firstValue } : firstValue;
}

function asArray(value: unknown): Value[] {
  if (value === undefined) return [];
  return (Array.isArray(value) ? value : [value]) as Value[];
}

function first(value: unknown): unknown {
  return Array.isArray(value) ? value[0] : value;
}

/** Leaves out undefined fields and empty arrays, as normalizeGraphQlItem does. */
function removeEmpty<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map(removeEmpty) as T;
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(
          ([, v]) => v !== undefined && !(Array.isArray(v) && v.length === 0),
        )
        .map(([k, v]) => [k, removeEmpty(v)]),
    ) as T;
  }
  return value;
}
