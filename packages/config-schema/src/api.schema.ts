import * as z from 'zod';

export const FederationMemberSchema = z
  .object({
    type: z.enum(['sparql', 'file']).meta({
      title: 'Source type',
      description:
        '"sparql" for a SPARQL endpoint, "file" for an RDF document such as a data dump (e.g. .nq, .ttl). ' +
        'Passed to Comunica as the forced source type, so the source is not probed to detect its type.',
    }),
    value: z.url().meta({
      title: 'Source URL',
      description: 'URL of the SPARQL endpoint or RDF document.',
    }),
  })
  .meta({
    title: 'Federation member',
    description: 'An RDF source to federate over.',
  });

export type FederationMember = z.infer<typeof FederationMemberSchema>;

export const ApiConfigSchema = z
  .object({
    type: z.enum(['graphql', 'sparql-federation', 'rest', 'mock']).default('graphql').meta({
      title: 'API type',
      description: 'The protocol used by the integration layer.',
    }),
    baseUrl: z
      .string()
      .optional()
      .meta({
        title: 'Integration layer URL',
        examples: [
          'http://localhost:4000/graphql',
          'https://datalaag.erfgoedzoeker.nl/v1',
        ],
        description:
          'Required when type is "graphql" or "rest". Not used when type is "mock".',
      }),
    federationMembers: z
      .array(FederationMemberSchema)
      .optional()
      .meta({
        title: 'Federation members',
        examples: [
          [
            { type: 'sparql', value: 'https://sparql.ldmax.nl/Q2798268' },
            {
              type: 'file',
              value:
                'https://data.tracelimburg.nl/decoraties/download/schemaorg.nq',
            },
          ],
        ],
        description:
          'RDF sources (SPARQL endpoints, data dumps) to federate over. Required when type is "sparql-federation". Not used otherwise.',
      }),
  })
  .superRefine((api, ctx) => {
    if (api.type === 'sparql-federation' && !api.federationMembers?.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['federationMembers'],
        message:
          'At least one federation member is required when type is "sparql-federation".',
      });
    }
  })
  .meta({
    title: 'Integration layer',
    description: 'Connection to the integration layer.',
  });

export type ApiConfig = z.infer<typeof ApiConfigSchema>;
