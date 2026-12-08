/**
 * SPARQL query templates for the sparql-federation API. Each template is a fixed query with
 * {{placeholders}} that are filled with fillTemplate().
 *
 * A search runs in one of two ways:
 * - Split ('ids' mode): MATCH_TEMPLATE streams the matching records and
 * other templates fetch fields of records in the requested page.
 * - Combined ('bindings' mode): MATCH_FIELDS_TEMPLATE streams the matching records together
 *   with their fields. LINKED_FIELDS_TEMPLATE is still needed for the linked resources.
 */

/**
 * All CreativeWorks matching {{textSearch}}, with the same fields as RECORD_FIELDS_TEMPLATE:
 * one row per value, with the predicate in ?p and the value in ?o.
 * {{limit}} and {{offset}} are complete SPARQL clauses or empty strings; they limit rows,
 * not records.
 */
export const MATCH_FIELDS_TEMPLATE = `PREFIX s: <https://schema.org/>
PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>
SELECT ?s ?p ?o WHERE {
  { SELECT DISTINCT ?s WHERE {
      ?s rdf:type s:CreativeWork .
      {{textSearch}}
  } }
  { ?s ?p ?o . FILTER(?p IN (s:name, s:description, rdf:type, s:dateCreated, s:material, s:about, s:associatedMedia)) }
}
{{limit}}
{{offset}}`;


/**
 * All CreativeWorks matching {{textSearch}} (see buildTextSearchPattern). One row per
 * matching value: ?text is the value, ?field which searchable field it is in.
 * With an empty {{textSearch}}, every CreativeWork is returned once, without ?text.
 * {{limit}} and {{offset}} are complete SPARQL clauses or empty strings. Applying them
 * limits rows, not distinct records, so the current search leaves both empty.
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

/**
 * DefinedTerms with a name starting with {{prefix}} (a lowercase string literal, e.g. `"kera"`),
 * case-insensitive. One row per matching name, in the ?s ?p ?o shape of RECORD_FIELDS_TEMPLATE,
 * so a term with several matching names repeats. The filtered name pattern comes first so
 * Comunica pushes it to each source and only joins rdf:type for the few matches.
 * Has no LIMIT: the caller stops reading once it has enough distinct terms.
 */
export const AUTOCOMPLETE_TEMPLATE = `PREFIX s: <https://schema.org/>
PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>
SELECT ?s ?p ?o WHERE {
  ?s s:name ?o .
  FILTER(STRSTARTS(LCASE(STR(?o)), {{prefix}}))
  ?s rdf:type s:DefinedTerm .
  BIND(s:name AS ?p)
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
