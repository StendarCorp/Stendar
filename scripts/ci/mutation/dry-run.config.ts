import { mutatePattern, mutationSlices, selectedMutationSlice } from './slices.ts';
import mutationRun from './stryker.config.ts';

const { slice } = selectedMutationSlice();
const testedTogether = [...mutationSlices.values()].filter(
  ({ tests }) => String(tests) === String(slice.tests),
);

export default {
  ...mutationRun,
  plugins: [...mutationRun.plugins, './scripts/ci/mutation/dry-run-reporter.ts'],
  mutate: testedTogether.flatMap(({ mutate }) => mutate.map(mutatePattern)),
  reporters: ['clear-text', 'dry-run-files'],
  dryRunOnly: true,
  disableBail: true,
};
