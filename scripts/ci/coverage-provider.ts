import v8 from '@vitest/coverage-v8';
import { V8CoverageProvider } from '@vitest/coverage-v8/dist/provider.js';
import libCoverage from 'istanbul-lib-coverage';
import type { CoverageMap } from 'istanbul-lib-coverage';

class SeparateCopiesProvider extends V8CoverageProvider {
  override createCoverageMap(): CoverageMap {
    const map = super.createCoverageMap();
    const addFirstCopy = map.addFileCoverage.bind(map);
    map.addFileCoverage = (coverage) => {
      const {
        path,
        statementMap,
        s,
        fnMap,
        f,
        branchMap,
        b,
        otherCopies = [],
      } = libCoverage.createFileCoverage(coverage).data;
      if (!map.files().includes(path)) {
        addFirstCopy(coverage);
        return;
      }
      const { data } = map.fileCoverageFor(path);
      data.otherCopies = [
        ...(data.otherCopies ?? []),
        { statementMap, s, fnMap, f, branchMap, b },
        ...otherCopies,
      ];
    };
    return map;
  }
}

export default { ...v8, getProvider: () => new SeparateCopiesProvider() };
