/**
 * SPARQL query templates for the sparql-federation API. Each template is a fixed query with
 * {{placeholders}} that are filled with fillTemplate(). Only generated, already-escaped SPARQL
 * goes into placeholders, never raw user input.
 *
 * A search runs in two steps:
 * 1. MATCH_TEMPLATE finds ALL matching records, with the text that matched, so they can be
 *    ranked in the app (sparql-ranking.ts) and the total is exact.
 * 2. RECORD_FIELDS_TEMPLATE and LINKED_FIELDS_TEMPLATE fetch the fields of only the records
 *    on the requested page.
 */

/**
 * All CreativeWorks matching {{textSearch}} (see buildTextSearchPattern). One row per
 * matching value: ?text is the value, ?field which searchable field it is in.
 * With an empty {{textSearch}}, every CreativeWork is returned once, without ?text.
 * {{limit}} and {{offset}} are complete SPARQL clauses or empty strings. Applying them
 * limits rows, not ranked records, so the current search leaves both empty.
 */
export const MATCH_TEMPLATE = `PREFIX s: <https://schema.org/>
PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>
SELECT ?s ?field ?text WHERE {
  ?s rdf:type s:CreativeWork .
  {{textSearch}}
}
{{limit}}
{{offset}}`;

/**
 * Counts distinct CreativeWorks matching {{textSearch}} before client-side ranking.
 * The current text pattern matches any search word, so this may differ from the
 * current ranked total for multi-word searches.
 */
export const COUNT_TEMPLATE = `PREFIX s: <https://schema.org/>
PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>
SELECT (COUNT(DISTINCT ?s) AS ?total) WHERE {
  ?s rdf:type s:CreativeWork .
  {{textSearch}}
}`;

/**
 * The fields shown in the search results, for the records in {{ids}} (space-separated IRIs
 * like `<https://…>`): one row per value, with the predicate in ?p and the value in ?o.
 * Matches DEFAULT_SEARCH_BINDINGS_MAPPING in sparql-normalize.ts.
 *
 * A single pattern with FILTER(?p IN …), so Comunica sends it to each source in one request.
 * Joining in the linked values (LINKED_FIELDS_TEMPLATE) made it ~350 requests and ~1.2 s.
 */
export const RECORD_FIELDS_TEMPLATE = `PREFIX s: <https://schema.org/>
PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>
SELECT ?s ?p ?o WHERE {
  VALUES ?s { {{ids}} }
  ?s ?p ?o .
  FILTER(?p IN (s:name, s:description, rdf:type, s:dateCreated, s:material, s:about, s:associatedMedia))
}`;

/** Name and thumbnail of the linked resources in {{ids}} (material, about, associatedMedia). */
export const LINKED_FIELDS_TEMPLATE = `PREFIX s: <https://schema.org/>
SELECT ?o ?linkedP ?linkedO WHERE {
  VALUES ?o { {{ids}} }
  ?o ?linkedP ?linkedO .
  FILTER(?linkedP IN (s:name, s:thumbnailUrl))
}`;

/** Replaces every {{key}} in the template. Throws if a placeholder has no value. */
export function fillTemplate(
  template: string,
  values: Record<string, string | number>,
): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
    if (!(key in values)) {
      throw new Error(`No value for template placeholder {{${key}}}`);
    }
    return String(values[key]);
  });
}
