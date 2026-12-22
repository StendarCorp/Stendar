import { InvalidArgumentError, Option } from 'commander';
import {
  despiteOptions,
  detailsOf,
  isFinding,
  type SomeUnsettled,
  type Unsettled,
} from './daemon-presence.js';

const collected = (value: string, previous: readonly string[]): readonly string[] => {
  if (!isFinding(value)) {
    throw new InvalidArgumentError('Name one finding as the command printed it.');
  }
  return [...previous, value];
};

export const despiteOption = (): Option =>
  new Option(
    '--despite <finding>',
    'Go on although Stendar could not check this finding, such as process:4711, record, socket or service:unknown. Repeat it for each finding that the command named',
  )
    .argParser(collected)
    .default([], 'none');

export const despiteRequested = (options: unknown): readonly string[] => {
  const value: unknown =
    typeof options === 'object' && options !== null && 'despite' in options
      ? options.despite
      : undefined;
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];
};

export const goOnAdvice = (command: string, unsettled: readonly Unsettled[]): string =>
  unsettled.length === 0
    ? 'Run `stendar doctor` for the next step.'
    : `Run \`stendar doctor\` for the next step, or run \`${command} ${despiteOptions(unsettled)}\` to go on anyway.`;

export const stopUnsettledMessage = (stop: {
  readonly unsettled: SomeUnsettled;
  readonly signalled: boolean;
}): string => {
  const processes = stop.unsettled.filter((item) => item.what === 'process');
  return `Stendar could not tell whether a daemon still runs: ${detailsOf(stop.unsettled)}. ${
    stop.signalled
      ? 'It sent the stop signal but could not confirm the exit.'
      : 'It sent no signal.'
  } ${goOnAdvice('stendar daemon stop', processes)}`;
};

export const startUnsettledWarning = (unsettled: SomeUnsettled): string =>
  `Stendar could not tell whether another daemon runs: ${detailsOf(unsettled)}. It starts this daemon anyway and keeps what it could not check on record.`;
