const CONTAINER_RUN = '(?:docker|podman) run';
const RUNS_CONTAINER_PATTERN = new RegExp(`(?<![A-Za-z0-9_-])${CONTAINER_RUN}$`, 'u');
const TAKES_PORT_OR_PATH_PATTERN = new RegExp(
  `(?<![A-Za-z0-9_-])(?:ssh|mkdir|${CONTAINER_RUN})$`,
  'u',
);
const PORT_OR_PATH_PATTERN =
  /^(?:(?:[0-9.]+:)?[0-9]{1,5}(?::[0-9]{1,5})?(?:\/[a-z]{3})?$|(?:~|\.{1,2})?\/)/u;
const USER_AND_GROUP_PATTERN = /^[0-9]{1,5}:[0-9]{1,5}$/u;
const LOGIN_NAME_PATTERN = /^(?!(?:https?|wss?):\/\/)[^\s:=,"'`]*:/u;
const LOGIN_FLAG_PATTERN = /^(?:-[uU]|--(?:proxy-)?user)$/u;

export const flagSecretStart = (
  command: string,
  flag: string,
  word: string,
): number | undefined => {
  if (flag === '-p') {
    return TAKES_PORT_OR_PATH_PATTERN.test(command) && PORT_OR_PATH_PATTERN.test(word)
      ? undefined
      : 0;
  }
  if (!LOGIN_FLAG_PATTERN.test(flag)) return undefined;
  if (RUNS_CONTAINER_PATTERN.test(command) && USER_AND_GROUP_PATTERN.test(word)) return undefined;
  return LOGIN_NAME_PATTERN.exec(word)?.[0].length;
};

const NAMED_FLAG_PATTERN = /^[_0-9]*--?([A-Za-z][A-Za-z0-9_-]*)$/u;
const HEADER_NAME_PATTERN = /^(?:[A-Za-z][A-Za-z0-9_]*(?:-[A-Za-z0-9_]+)+|cookie|authorization)$/iu;

export const entrySecretStart = (
  before: readonly string[],
  word: string,
  namesSecret: (name: string) => boolean,
): number | undefined => {
  const last = before.at(-1);
  if (last === undefined) return undefined;
  const name = NAMED_FLAG_PATTERN.exec(last)?.[1] ?? HEADER_NAME_PATTERN.exec(last)?.[0] ?? '';
  return namesSecret(name) ? 0 : flagSecretStart(before.slice(0, -1).join(' '), last, word);
};
