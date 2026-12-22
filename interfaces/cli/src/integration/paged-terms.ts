import { stopPagingAnswer, type ShownTerms, type SummaryScreens } from './terms-confirmation.js';
import { brokenRows, fitsLaidOut, type TermsText, type TerminalScreen } from './terminal-terms.js';

const fitsWith = (rows: readonly TermsText[], prompt: string, screen: TerminalScreen): boolean =>
  fitsLaidOut([...rows, '', prompt], screen);

const screensOf = (
  shown: readonly TermsText[],
  input: { readonly next: TermsText; readonly lastEcho: string },
  screen: TerminalScreen,
): SummaryScreens | 'terminal-too-small' => {
  const pageEcho = `${input.next}${stopPagingAnswer}`;
  const rows = brokenRows(shown, screen);
  let lastFirst = rows.length;
  while (lastFirst > 0 && fitsWith(rows.slice(lastFirst - 1), input.lastEcho, screen)) {
    lastFirst -= 1;
  }
  const last = rows.slice(lastFirst);
  if (!fitsWith(last, input.lastEcho, screen)) return 'terminal-too-small';
  const pages: (readonly TermsText[])[] = [];
  let first = 0;
  while (first < lastFirst) {
    let end = first;
    while (end < lastFirst && fitsWith(rows.slice(first, end + 1), pageEcho, screen)) end += 1;
    if (end === first) return 'terminal-too-small';
    pages.push(rows.slice(first, end));
    first = end;
  }
  return {
    above: [],
    pages: pages.map((page) => ({ terms: page, next: input.next })),
    last,
  };
};

export const pagedTerms = (
  rows: readonly TermsText[],
  input: { readonly next: TermsText; readonly lastEcho: string },
): ShownTerms => ({
  kind: 'paged',
  screensFor: (screen) => screensOf(rows, input, screen),
});
