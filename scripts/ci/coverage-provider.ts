import v8 from '@vitest/coverage-v8';
import { V8CoverageProvider } from '@vitest/coverage-v8/dist/provider.js';
import libCoverage from 'istanbul-lib-coverage';
import type { CoverageMap } from 'istanbul-lib-coverage';

const appended = <T>(
  first: Readonly<Record<string, T>>,
  second: Readonly<Record<string, T>>,
): Record<string, T> =>
  Object.fromEntries(
    [...Object.values(first), ...Object.values(second)].map((value, index) => [index, value]),
  );

class SeparateCopiesProvider extends V8CoverageProvider {
  override createCoverageMap(): CoverageMap {
    const map = super.createCoverageMap();
    const addFirstCopy = map.addFileCoverage.bind(map);
    map.addFileCoverage = (coverage) => {
      const copy = libCoverage.createFileCoverage(coverage).data;
      if (!map.files().includes(copy.path)) {
        addFirstCopy(coverage);
        return;
      }
      const { data } = map.fileCoverageFor(copy.path);
      data.statementMap = appended(data.statementMap, copy.statementMap);
      data.s = appended(data.s, copy.s);
      data.fnMap = appended(data.fnMap, copy.fnMap);
      data.f = appended(data.f, copy.f);
      data.branchMap = appended(data.branchMap, copy.branchMap);
      data.b = appended(data.b, copy.b);
    };
    return map;
  }
}

export default { ...v8, getProvider: () => new SeparateCopiesProvider() };
