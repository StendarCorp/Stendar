import { Effect } from 'effect';

const redactionMarker = '[redacted secret]';
const inspectSymbol = Symbol.for('nodejs.util.inspect.custom');
const decoder = new TextDecoder('utf-8');
const lazyRevealMessage =
  'revealBytes wipes its copy when the callback returns or its promise settles, so the callback must not return an Effect, which would run after the wipe';

export class SecretWiped extends Error {
  override readonly name = 'SecretWiped';

  constructor() {
    super('the secret was already wiped');
  }
}

export class Secret {
  readonly kind = 'secret' as const;
  #bytes: Uint8Array | undefined;

  private constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
  }

  static adopt(bytes: Uint8Array): Secret {
    return new Secret(bytes);
  }

  static fromText(text: string): Secret {
    return new Secret(new TextEncoder().encode(text));
  }

  get byteLength(): number {
    return this.#bytes?.byteLength ?? 0;
  }

  get wiped(): boolean {
    return this.#bytes === undefined;
  }

  reveal<A>(use: (text: string) => A): A {
    return use(decoder.decode(this.#held()));
  }

  revealBytes<A>(use: (bytes: Uint8Array) => Promise<A>): Promise<A>;
  revealBytes<A>(use: (bytes: Uint8Array) => A): A;
  revealBytes(use: (bytes: Uint8Array) => unknown): unknown {
    const copy = Uint8Array.from(this.#held());
    const wipeCopy = (): void => {
      copy.fill(0);
    };
    let result: unknown;
    try {
      result = use(copy);
    } catch (cause) {
      wipeCopy();
      throw cause;
    }
    if (Effect.isEffect(result)) {
      wipeCopy();
      throw new TypeError(lazyRevealMessage);
    }
    if (result instanceof Promise) return result.finally(wipeCopy);
    wipeCopy();
    return result;
  }

  equals(other: Secret): boolean {
    const mine = this.#held();
    const theirs = other.#held();
    let difference = mine.byteLength ^ theirs.byteLength;
    const length = Math.max(mine.byteLength, theirs.byteLength);
    for (let index = 0; index < length; index += 1) {
      difference |= (mine[index] ?? 0) ^ (theirs[index] ?? 0);
    }
    return difference === 0;
  }

  wipe(): void {
    this.#bytes?.fill(0);
    this.#bytes = undefined;
  }

  toString(): string {
    return redactionMarker;
  }

  toJSON(): string {
    return redactionMarker;
  }

  [Symbol.toPrimitive](): string {
    return redactionMarker;
  }

  [inspectSymbol](): string {
    return redactionMarker;
  }

  #held(): Uint8Array {
    if (this.#bytes === undefined) throw new SecretWiped();
    return this.#bytes;
  }
}

export const SECRET_REDACTION_MARKER = redactionMarker;
