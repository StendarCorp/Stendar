const repeatVerb =
  /\b(?:run|invoke|repeat|propose|try)\b[^]*?\b(?:again|the same)\b|(?<![\w.-])retry(?![\w.-])/iu;
const conditionAfterAgain = /\bagain\b[^]*?\b(?:if|unless|once|until)\b/iu;
const refusal = /^(?:do not|don't|never)\b/iu;

const sentences = (text: string): readonly string[] =>
  text
    .split(/(?<=[.!?])\s+/u)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);

const advisesRepeat = (sentence: string): boolean =>
  repeatVerb.test(sentence) && !refusal.test(sentence);

export const repeatAdvice = (text: string): readonly string[] =>
  sentences(text).filter(advisesRepeat);

export const conditionalRepeatAdvice = (text: string): readonly string[] =>
  repeatAdvice(text).filter((sentence) => conditionAfterAgain.test(sentence));
