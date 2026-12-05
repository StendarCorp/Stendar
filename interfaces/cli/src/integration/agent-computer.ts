import {
  systemInstallationPresent,
  readInstallationProfileRecord,
  runningBuild,
} from '@stendar/client-protocol/installation';
import { resolveInstallationLayout } from '@stendar/control/lifecycle';
import { literal, type TermsText } from './terminal-terms.js';

export const onAgentComputer = (runtime: {
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}): boolean => {
  const layout = resolveInstallationLayout({
    build: runningBuild(),
    platform: runtime.platform ?? process.platform,
    env: runtime.env ?? process.env,
    systemInstallation: systemInstallationPresent,
    profileRecord: readInstallationProfileRecord,
  });
  return layout.kind === 'located' && layout.profile === 'agent-computer';
};

export const agentComputerStatements: readonly TermsText[] = [
  literal(
    'An over-eager agent is subject to your policy and live limits when it uses Stendar. An eligible proposal can run if policy allows it or a standing authorization covers it. The audit log records what happened.',
  ),
  literal(
    'A hostile agent, one that follows injected instructions and knows Stendar, is not stopped. It shares this OS account and may have sudo. It can read and rewrite product.sqlite, including your standing authorizations, the audit log and this profile setting, read every agent credential, run any stendar command, and replace the launcher to catch a passphrase.',
  ),
  literal('The provider that runs this computer can read everything on it.'),
  literal(
    'The only hard limit is at the venue. A trade-only Coinbase key that cannot transfer, on a portfolio that holds only what you accept losing, caps the loss. Nothing on this computer can raise that cap.',
  ),
];

export const agentComputerShortStatements: readonly string[] = [
  'Policy and live limits apply when an agent uses Stendar. The audit log records what happened.',
  'A hostile agent is not stopped: it can rewrite the database, read credentials and replace the launcher.',
  'The provider that runs this computer can read everything on it.',
  'The only hard limit is the venue key and the portfolio it trades.',
];

export const agentComputerConfirmPhrase = 'yes';

export const agentComputerConfirmPrompt = literal(
  "Type yes to use the agent's own computer profile: ",
);

export const leaveAgentComputerStatement = literal(
  "Leaving the agent's own computer profile lets the next stendar mcp setup give a client actions:approve-on-card, so an agent that controls that client could answer your approval cards. Leave it only if no AI agent controls this computer.",
);

export const leaveAgentComputerPrompt = literal('Type yes to use the same-user profile: ');

export const agentComputerMarkerQuestion =
  'An AI client set an environment variable in this shell. Does an AI agent control this computer, such as Grok Bot on its own cloud computer? [yes/no] (Enter for no) ';

export const agentComputerApprovalNotice = [
  'With the default policy, an eligible proposal waits for your approval unless a standing authorization covers it. Decide with stendar proposals decide at a terminal you control, such as during Grok Bot\u2019s Take control, or on Telegram. If you do not decide in time, it expires.',
  'To approve on Telegram, run stendar messaging telegram connect next, then stendar messaging telegram decisions --mode approve-and-reject --cap <usd>.',
].join('\n');

export const agentComputerApproveWarning =
  "Warning: this install uses the agent's own computer profile. If an agent such as Grok Bot runs this computer, ask it for a sensitive handoff before you type the login passphrase, so it knows not to watch. An agent that shares this OS account could have replaced the stendar launcher to record what you type.";

export const agentComputerCardScopeWarning =
  "Warning: this install uses the agent's own computer profile. A credential with actions:approve-on-card can answer approval cards, and the agent that controls this computer could answer them for you.";

export const agentComputerBrowserAdvice =
  "Do not sign in to Coinbase in this computer's browser. An agent that controls this computer could use that session to create its own key.";
