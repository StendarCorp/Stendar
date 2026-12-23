export const linkedPrompts = {
  first: 'The terms of the first question.\n\nType first: ',
  second: 'Type second: ',
} as const;

export const onePrompt = {
  choice: 'Left or right? [left/right] ',
  secret: 'Test passphrase: ',
} as const;

export const choiceWait = { milliseconds: 1500, message: 'no choice in time' } as const;

const windowChangePrompts = ['linked', 'choice', 'secret'] as const;

export type WindowChangePrompt = (typeof windowChangePrompts)[number];

export const isWindowChangePrompt = (value: string | undefined): value is WindowChangePrompt =>
  windowChangePrompts.some((prompt) => prompt === value);
