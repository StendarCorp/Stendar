import {
  EMERGENCY_STOP_EFFECT,
  EMERGENCY_STOP_TOOL,
  SENT_WORK_MAY_FINISH,
} from './server-options.js';

export type ToolCode = typeof import('./tool-code.js');

type LoadedToolCode =
  | { readonly kind: 'loaded'; readonly code: ToolCode }
  | { readonly kind: 'failed' };

export type ToolLoader = () => Promise<LoadedToolCode>;

const SENT_NOTHING =
  "Stendar's tools could not load, so this call sent nothing to Stendar. Restart this app to try again.";
const STOP_FROM_A_TERMINAL = `To stop from a terminal, a user with emergency stop authority at global scope runs stendar emergency stop --scope global. It ${EMERGENCY_STOP_EFFECT}, but ${SENT_WORK_MAY_FINISH}: check stendar actions list.`;

export const toolsNotLoaded = (tool?: string): Error =>
  new Error(
    tool === EMERGENCY_STOP_TOOL ? `${SENT_NOTHING} ${STOP_FROM_A_TERMINAL}` : SENT_NOTHING,
  );

export const toolLoader = (reportFailure: (error: unknown) => void): ToolLoader => {
  let loading: Promise<LoadedToolCode> | undefined;
  const load = (): Promise<LoadedToolCode> => {
    const imported = import('./tool-code.js');
    void imported.catch(reportFailure).catch(() => undefined);
    return imported.then(
      (code) => ({ kind: 'loaded', code }),
      () => ({ kind: 'failed' }),
    );
  };
  return () => (loading ??= load());
};
