import { Effect } from 'effect';
import type { Writable } from 'node:stream';
import { literal, readableAfterResize, viewOf, type TerminalView } from './terminal-terms.js';

const windowChangeSignal = 'SIGWINCH';

export const freshOutput = <W extends Writable>(output: W): W => {
  if ('_refreshSize' in output && typeof output._refreshSize === 'function') {
    Reflect.apply(output._refreshSize, output, []);
  }
  return output;
};

const sameView = (left: TerminalView, right: TerminalView): boolean =>
  left.width === right.width &&
  left.screen.rows === right.screen.rows &&
  left.screen.columns === right.screen.columns;

export interface ScreenText {
  readonly counted: string;
  readonly whole: string;
}

type ScreenStanding = 'shown' | 'changed' | 'unreadable';

export const shownAgainNotice = literal(
  'The terminal window changed, so this is shown again. Type the answer again.\n',
);

export class WatchedScreen {
  readonly #output: Writable;
  readonly #listeners = new Set<() => void>();
  #showing: (ScreenText & { readonly view: TerminalView }) | undefined;
  #standing: ScreenStanding = 'shown';
  readonly #unreadable = new AbortController();
  #changes = 0;

  private constructor(output: Writable) {
    this.#output = output;
  }

  static whileAsking<A>(
    output: Writable,
    ask: (screen: WatchedScreen) => Effect.Effect<A>,
  ): Effect.Effect<A> {
    return Effect.suspend(() => {
      const screen = new WatchedScreen(output);
      const windowChanged = (): void => screen.#windowChanged();
      return Effect.acquireUseRelease(
        Effect.sync(() => {
          output.on('resize', windowChanged);
          process.on(windowChangeSignal, windowChanged);
        }),
        () => ask(screen),
        () =>
          Effect.sync(() => {
            output.off('resize', windowChanged);
            process.off(windowChangeSignal, windowChanged);
          }),
      );
    });
  }

  #windowChanged(): void {
    const now = viewOf(freshOutput(this.#output));
    if (this.#showing === undefined || this.#standing === 'unreadable') return;
    this.#changes += 1;
    if (!this.#fits(this.#showing, now)) {
      this.#noLongerFits();
      return;
    }
    this.#standing = 'changed';
    for (const changed of this.#listeners) changed();
  }

  #noLongerFits(): void {
    this.#standing = 'unreadable';
    this.#unreadable.abort();
  }

  #fits(
    showing: { readonly counted: string; readonly view: TerminalView },
    now: TerminalView,
  ): boolean {
    return readableAfterResize({ text: showing.counted, written: showing.view, now });
  }

  #show(text: ScreenText, view: TerminalView): boolean {
    if (!this.#fits({ ...text, view }, viewOf(this.#output))) return false;
    this.#showing = { ...text, view };
    this.#standing = 'shown';
    return true;
  }

  standing(): ScreenStanding {
    return this.#standing;
  }

  get unreadable(): AbortSignal {
    return this.#unreadable.signal;
  }

  changes(): number {
    return this.#changes;
  }

  onChange(changed: () => void): () => void {
    this.#listeners.add(changed);
    return () => {
      this.#listeners.delete(changed);
    };
  }

  laidOutWidth(): number {
    return (this.#showing?.view ?? viewOf(this.#output)).width;
  }

  currentWidth(): number {
    return viewOf(freshOutput(this.#output)).width;
  }

  remeasure(): void {
    const now = viewOf(freshOutput(this.#output));
    if (this.#standing !== 'shown' || this.#showing === undefined) return;
    if (!sameView(this.#showing.view, now)) this.#windowChanged();
  }

  showNew(text: ScreenText): boolean {
    if (this.#standing === 'unreadable') return false;
    this.#showing = undefined;
    return this.#show(text, viewOf(freshOutput(this.#output)));
  }

  showMore(text: ScreenText): 'more' | 'again' | 'does-not-fit' {
    this.remeasure();
    if (this.#showing === undefined || this.#standing === 'unreadable') return 'does-not-fit';
    const changed = this.#standing === 'changed';
    const view = changed ? viewOf(this.#output) : this.#showing.view;
    if (!this.#show(text, view)) return 'does-not-fit';
    return changed ? 'again' : 'more';
  }

  showAgain(): void {
    const now = viewOf(freshOutput(this.#output));
    if (this.#showing === undefined || this.#standing === 'unreadable') return;
    if (this.#show(this.#showing, now)) {
      this.#output.write(`\n${shownAgainNotice}${this.#showing.whole}`);
    } else {
      this.#noLongerFits();
    }
  }
}
