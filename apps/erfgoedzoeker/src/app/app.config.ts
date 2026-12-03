import { registerLocaleData } from '@angular/common';
import { provideHttpClient, withXhr } from '@angular/common/http';
import localeNl from '@angular/common/locales/nl';
import {
  ApplicationConfig,
  LOCALE_ID,
  provideAppInitializer,
  provideBrowserGlobalErrorListeners,
} from '@angular/core';
import { provideRouter, UrlSerializer } from '@angular/router';
import { ApiService } from './api/api.service';
import { GraphqlApiService } from './api/graphql-api.service';
import { MockApiService } from './api/mock-api.service';
import { RestApiService } from './api/rest-api.service';
import { initializeAppConfig } from './config/config.initializer';
import { ConfigService } from './config/config.service';
import { appRoutes } from './routing/app.routes';
import { ErfgoedzoekerUrlSerializer } from './routing/erfgoedzoeker-url-serializer';
import { SparqlFederationApiService } from './api/sparql-federation-api.service';

registerLocaleData(localeNl);

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    provideRouter(appRoutes),
    provideHttpClient(withXhr()),
    { provide: LOCALE_ID, useValue: 'nl-NL' },
    { provide: UrlSerializer, useClass: ErfgoedzoekerUrlSerializer },
    GraphqlApiService,
    RestApiService,
    MockApiService,
    SparqlFederationApiService,
    {
      provide: ApiService,
      useFactory: (
        config: ConfigService,
        sparqlFederation: SparqlFederationApiService,
        graphql: GraphqlApiService,
        rest: RestApiService,
        mock: MockApiService,
      ) => {
        const type = config.apiType();
        if (type === 'sparql-federation') return sparqlFederation;
        if (type === 'rest') return rest;
        if (type === 'mock') return mock;
        return graphql;
      },
      deps: [ConfigService, SparqlFederationApiService, GraphqlApiService, RestApiService, MockApiService],
    },
    provideAppInitializer(initializeAppConfig),
  ],
};
