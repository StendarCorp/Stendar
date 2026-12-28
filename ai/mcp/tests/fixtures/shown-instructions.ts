const CODEX_LONGEST_WHOLE_LINE = 250;
const CODEX_KEPT_OF_A_LONGER_LINE = 247;

export const lineCodexShows = (instructions = ''): string => {
  const characters = [...(instructions.trim().split('\n')[0] ?? '')];
  return characters.length <= CODEX_LONGEST_WHOLE_LINE
    ? characters.join('')
    : `${characters.slice(0, CODEX_KEPT_OF_A_LONGER_LINE).join('')}...`;
};

export const HOW_TO_STOP =
  /to stop trading or everything, call stendar_emergency_stop for your own work \(self\)\..*say stopped only for the scope it answers stopped\b.*a user with emergency stop authority at global scope runs stendar emergency stop --scope global\.$/iu;
