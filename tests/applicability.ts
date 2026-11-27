export interface LaneRequirement {
  readonly lane: 'ubuntu-latest' | 'macos-latest' | 'release-tarball';
  readonly condition: boolean;
  readonly reason: string;
}

export function requireLane(
  context: { readonly skip: (condition: boolean, note: string) => void },
  requirement: LaneRequirement,
): void {
  if (requirement.condition) return;
  if (process.env.STENDAR_TEST_LANE === requirement.lane) {
    throw new Error(
      `The ${requirement.lane} lane lacks its promised condition: ${requirement.reason}`,
    );
  }
  context.skip(true, requirement.reason);
}
