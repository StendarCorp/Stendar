import { Writable } from 'node:stream';

export interface Size {
  readonly rows: number;
  readonly columns: number;
}

export class TerminalOutput extends Writable {
  readonly isTTY = true;
  text = '';
  rows: number;
  columns: number;
  private window: Size;
  private readonly onWrite: (output: TerminalOutput, chunk: string) => void;
  constructor(
    size: Size,
    onWrite: (output: TerminalOutput, chunk: string) => void = () => undefined,
  ) {
    super();
    this.onWrite = onWrite;
    this.rows = size.rows;
    this.columns = size.columns;
    this.window = size;
  }
  override _write(chunk: unknown, _encoding: BufferEncoding, callback: () => void): void {
    this.text += String(chunk);
    this.onWrite(this, String(chunk));
    callback();
  }
  getWindowSize(): [number, number] {
    return [this.window.columns, this.window.rows];
  }
  resizeSilently(size: Size): void {
    this.window = size;
  }
  resize(size: Size): void {
    this.window = size;
    this.rows = size.rows;
    this.columns = size.columns;
    this.emit('resize');
  }
}

export const standard: Size = { rows: 24, columns: 80 };

export const windowSignal = (): void => {
  process.emit('SIGWINCH', 'SIGWINCH');
};
