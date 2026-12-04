import { type ParseError, TokenType, tokenize } from '@csstools/css-tokenizer';
import { type LexedComment, type LexedScan, lineStarts, locate } from './hash-comment-scanners.ts';

export function scanCssComments(source: string): LexedScan {
  const parseErrors: ParseError[] = [];
  const tokens = tokenize(
    { css: source },
    {
      onParseError: (error) => {
        parseErrors.push(error);
      },
    },
  );
  const starts = lineStarts(source);
  const [parseError] = parseErrors;
  if (parseError)
    return {
      syntaxError: { ...locate(starts, parseError.sourceStart), reason: parseError.message },
    };
  const comments: LexedComment[] = [];
  for (const [type, text, start, lastIndex] of tokens) {
    if (type === TokenType.BadURL)
      return {
        syntaxError: {
          ...locate(starts, start),
          reason: 'a url( value is malformed, so the tokenizer skipped the rest of it',
        },
      };
    if (type === TokenType.Comment)
      comments.push({ start, end: lastIndex + 1, ...locate(starts, start), text });
  }
  return { comments };
}
