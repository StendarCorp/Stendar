import type {
  CoinbaseFixtureAccountEndpoint,
  CoinbaseFixtureConfiguration,
  CoinbaseFixtureCreateFaultKind,
  CoinbaseFixtureResponseFaultKind,
} from './configuration.js';

export const responseFaultFor = ({
  configuration,
  endpoint,
  occurrence,
  page,
}: {
  readonly configuration: CoinbaseFixtureConfiguration;
  readonly endpoint: CoinbaseFixtureAccountEndpoint;
  readonly occurrence: number;
  readonly page: number | null;
}): CoinbaseFixtureResponseFaultKind | null => {
  for (const fault of configuration.faults) {
    if (fault.endpoint === 'create_order' || fault.endpoint === 'search_orders') continue;
    if (fault.endpoint !== endpoint || fault.occurrence !== occurrence) continue;
    if (fault.endpoint === 'accounts') {
      if (fault.page === undefined || fault.page === page) return fault.kind;
    } else if (fault.kind !== 'portfolio_change') {
      return fault.kind;
    }
  }
  return null;
};

export const changedPortfolioUuidAt = ({
  configuration,
  occurrence,
}: {
  readonly configuration: CoinbaseFixtureConfiguration;
  readonly occurrence: number;
}): string | null => {
  const { changedPortfolioUuid } = configuration.portfolio;
  const changed = configuration.faults.some(
    (fault) => fault.kind === 'portfolio_change' && fault.occurrence <= occurrence,
  );
  return changed && changedPortfolioUuid !== undefined ? changedPortfolioUuid : null;
};

export const createFaultFor = ({
  configuration,
  occurrence,
}: {
  readonly configuration: CoinbaseFixtureConfiguration;
  readonly occurrence: number;
}): CoinbaseFixtureCreateFaultKind | null => {
  for (const fault of configuration.faults) {
    if (fault.endpoint === 'create_order' && fault.occurrence === occurrence) return fault.kind;
  }
  return null;
};

export const searchHidesFor = ({
  configuration,
  createOccurrence,
}: {
  readonly configuration: CoinbaseFixtureConfiguration;
  readonly createOccurrence: number;
}): number =>
  configuration.faults.reduce(
    (hides, fault) =>
      fault.endpoint === 'search_orders' && fault.createOccurrence === createOccurrence
        ? hides + fault.searches
        : hides,
    0,
  );
