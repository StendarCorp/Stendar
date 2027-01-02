export const page = { cursor: 'selects-the-page', limit: 'selects-the-page' } as const;

export const signed = {
  challengeId: 'proves-the-caller',
  signature: 'proves-the-caller',
} as const;

export const signedInSession = {
  ...signed,
  sessionId: 'proves-the-caller',
  challenge: 'proves-the-caller',
} as const;

export const noSubject = { asked: {}, itself: 'states-no-fact-twice' } as const;
