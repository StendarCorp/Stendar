type AttributeText = Pick<string, 'length' | 'charAt' | 'codePointAt' | 'slice'>;

const ATTRIBUTE_SPACING = /^[\s\p{Cf}]$/u;

const codePointAt = (text: AttributeText, index: number): string => {
  const point = text.codePointAt(index);
  return point === undefined ? '' : String.fromCodePoint(point);
};

const afterSpacing = (text: AttributeText, start: number): number => {
  let index = start;
  while (index < text.length) {
    const character = codePointAt(text, index);
    if (!ATTRIBUTE_SPACING.test(character)) break;
    index += character.length;
  }
  return index;
};

const endOfAttributeRun = (text: AttributeText, start: number, part: 'name' | 'value'): number => {
  let index = start;
  while (index < text.length) {
    const character = codePointAt(text, index);
    if (
      character === '<' ||
      character === '>' ||
      (part === 'name' && character === '=') ||
      (character === '/' && text.charAt(index + 1) === '>') ||
      ATTRIBUTE_SPACING.test(character)
    ) {
      break;
    }
    index += character.length;
  }
  return index;
};

interface AttributePrefix {
  readonly end: number;
  readonly assignedName: string | undefined;
}

export const scanAttributePrefix = (text: AttributeText, start: number): AttributePrefix => {
  const nameStart = afterSpacing(text, start);
  const nameEnd = endOfAttributeRun(text, nameStart, 'name');
  const end = afterSpacing(text, nameEnd);
  return text.charAt(end) === '='
    ? { end: afterSpacing(text, end + 1), assignedName: text.slice(nameStart, nameEnd) }
    : { end, assignedName: undefined };
};

export const scanUnquotedAttributeEnd = (text: AttributeText, start: number): number =>
  endOfAttributeRun(text, start, 'value');
