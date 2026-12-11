import { characterRunEndLookup } from './character-run-end.js';
import {
  assignmentOperatorEndAt,
  isUnquotedValueDelimiter,
  isWhitespace,
  startsComment,
  STRUCTURE_CLOSE_SET,
} from './keyed-value-probes.js';
import type { SanitizerWork } from './sanitizer-work.js';

const BASELINE_KEY =
  /(?<![A-Za-z0-9_])(?:api[_-]?private[_-]?key|private[_-]?key|secret[_-]?key|api[_-]?key|authorization|credentials?|mnemonic|password|token|secret|seed|auth)/giu;

interface BaselineAssignment {
  readonly key: string;
  readonly start: number;
  readonly end: number;
}

export function* baselineAssignments(
  text: string,
  work?: SanitizerWork,
): IterableIterator<BaselineAssignment> {
  work?.('modeledDetectorUnits', text.length);
  const afterWhitespace = characterRunEndLookup(text, isWhitespace);
  const valueEndAt = characterRunEndLookup(
    text,
    (character) => !isUnquotedValueDelimiter(character),
  );
  const afterClosers = characterRunEndLookup(text, (character) =>
    STRUCTURE_CLOSE_SET.has(character),
  );
  const keys = new RegExp(BASELINE_KEY.source, BASELINE_KEY.flags);
  let index = 0;
  while (index < text.length) {
    keys.lastIndex = index;
    const found = keys.exec(text);
    if (found === null) return;
    work?.('candidateChecks', 1);
    const [key] = found;
    index = found.index;
    const operatorEnd = assignmentOperatorEndAt(
      text,
      afterWhitespace(index + key.length),
      'baseline',
    );
    if (operatorEnd === undefined) {
      index += 1;
      continue;
    }
    const start = afterWhitespace(operatorEnd);
    if (startsComment(text, start)) {
      index += 1;
      continue;
    }
    const end = valueEndAt(start);
    if (end <= start || afterClosers(start) === end) {
      index += 1;
      continue;
    }
    index = end;
    yield { key, start, end };
  }
}
