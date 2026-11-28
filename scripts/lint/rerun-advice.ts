const repeatVerb =
  /\b(?:run|invoke|repeat|propose|try|send|submit|call|answer)\b[^]*?\b(?:again|the same|a second time|once more)\b|(?<![\w.-])(?:retry|rerun|re-run)(?![\w-]|\s*[:=]|\.\w)/iu;
const conditionAfterRepeat = new RegExp(
  `(?:${repeatVerb.source})[^]*?\\b(?:if|unless|once|until)\\b|\\b(?:check|read|look)\\b[^]*?\\bbefore\\b[^]*?(?:${repeatVerb.source})`,
  'iu',
);
const refusal = /^(?:do not|don't|never)\b/iu;

const sentences = (text: string): readonly string[] =>
  text
    .split(/(?<=[.!?;])\s+/u)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);

const advisesRepeat = (sentence: string): boolean =>
  repeatVerb.test(sentence) && !refusal.test(sentence);

export const repeatAdvice = (text: string): readonly string[] =>
  sentences(text).filter(advisesRepeat);

export const conditionalRepeatAdvice = (text: string): readonly string[] =>
  repeatAdvice(text).filter((sentence) => conditionAfterRepeat.test(sentence));
