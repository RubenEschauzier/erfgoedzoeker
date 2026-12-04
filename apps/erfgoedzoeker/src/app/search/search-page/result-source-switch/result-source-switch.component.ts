import {
    ChangeDetectionStrategy,
    Component,
    computed,
    inject,
} from '@angular/core';
import {
    ResultSource,
    ResultSourceService,
} from '../../../api/sparql/source-comparison.service';
import { ConfigService } from '../../../config/config.service';
import { SearchStore } from '../../state/search.store';

/**
 * DEV-ONLY (sparql-federation pilot): switches the shown search results between the GraphQL
 * integration layer and SPARQL federation (Comunica). Only shown with the sparql-federation API.
 */
@Component({
  selector: 'app-result-source-switch',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './result-source-switch.component.html',
})
export class ResultSourceSwitchComponent {
  private configService = inject(ConfigService);
  private resultSource = inject(ResultSourceService);
  private searchStore = inject(SearchStore);

  protected readonly visible = computed(
    () => this.configService.apiType() === 'sparql-federation',
  );
  protected readonly source = this.resultSource.source;
  protected readonly options: { value: ResultSource; label: string }[] = [
    { value: 'graphql', label: 'GraphQL' },
    { value: 'sparql', label: 'SPARQL (Comunica)' },
  ];

  protected select(source: ResultSource): void {
    if (source === this.source()) return;
    this.resultSource.set(source);
    this.searchStore.refresh();
  }
}
