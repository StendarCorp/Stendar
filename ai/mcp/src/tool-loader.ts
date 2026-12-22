import { EMERGENCY_STOP_TOOL } from './server-options.js';

export type ToolCode = typeof import('./tool-code.js');

type LoadedToolCode =
  | { readonly kind: 'loaded'; readonly code: ToolCode }
  | { readonly kind: 'failed' };

export type ToolLoader = () => Promise<LoadedToolCode>;

const SENT_NOTHING =
  "Stendar's tools could not load, so this call sent nothing to Stendar. Restart this app to try again.";
const STOP_FROM_A_TERMINAL =
  'To stop everything now, run stendar emergency stop --scope global in a terminal.';

export const toolsNotLoaded = (tool?: string): Error =>
  new Error(
    tool === EMERGENCY_STOP_TOOL ? `${SENT_NOTHING} ${STOP_FROM_A_TERMINAL}` : SENT_NOTHING,
  );

export const toolLoader = (reportFailure: (error: unknown) => void): ToolLoader => {
  let loading: Promise<LoadedToolCode> | undefined;
  const load = async (): Promise<LoadedToolCode> => {
    try {
      return { kind: 'loaded', code: await import('./tool-code.js') };
    } catch (error) {
      reportFailure(error);
      return { kind: 'failed' };
    }
  };
  return () => (loading ??= load());
};
