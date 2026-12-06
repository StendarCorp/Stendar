import { QUOTE_CHARACTER_SET, type KeyedValueProbes } from './keyed-value-probes.js';

const MEMBER_NAME = 'kty';
const KEY_CHARACTER_OR_HYPHEN = /^[A-Za-z0-9_-]$/u;

type MemberText = Pick<string, 'length' | 'charAt' | 'startsWith'>;
type MemberProbes = Pick<KeyedValueProbes, 'afterEscapes' | 'afterWhitespace'>;

export const jsonWebKeyMemberPositions = (
  text: MemberText,
  { afterEscapes, afterWhitespace }: MemberProbes,
): readonly number[] => {
  const members: number[] = [];
  let from = 0;
  while (from < text.length) {
    const start = from;
    from += 1;
    if (
      !text.startsWith(MEMBER_NAME, start) ||
      KEY_CHARACTER_OR_HYPHEN.test(text.charAt(start - 1))
    )
      continue;

    const afterEscapeRun = afterEscapes(start + MEMBER_NAME.length);
    const afterQuote = QUOTE_CHARACTER_SET.has(text.charAt(afterEscapeRun))
      ? afterEscapeRun + 1
      : afterEscapeRun;
    const operator = afterWhitespace(afterQuote);
    const character = text.charAt(operator);
    if (character !== ':' && character !== '=') continue;
    members.push(start);
    from = operator + 1;
  }
  return members;
};
