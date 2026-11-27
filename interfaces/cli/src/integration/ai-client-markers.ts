export const aiClientMarkers: readonly string[] = [
  'CLAUDECODE',
  'CLAUDE_CODE_CHILD_SESSION',
  'AI_AGENT',
  'CODEX_CI',
  'CODEX_THREAD_ID',
  'COPILOT_AGENT',
  'COPILOT_CLI',
  'GEMINI_CLI',
  'QWEN_CODE',
  'OPENCODE',
  'CRUSH',
  'AGENT_SESSION_ID',
  'CLINE_ACTIVE',
  'ROO_ACTIVE',
  'ROO_CLI_RUNTIME',
  'AUGMENT_AGENT',
  'PI_CODING_AGENT',
  'OPENCLAW_SHELL',
  'CURSOR_AGENT',
  'GROK_BOT_CLAIM_PRINCIPAL',
];

export const withoutAiClientMarkers = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !aiClientMarkers.includes(name)));
