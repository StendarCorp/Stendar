import { APP_CARD_ANSWER_TOOL, APP_CARD_META_KEY } from './approval-card.js';

const APP_SCRIPT = `
const pending = new Map();
let nextId = 1;
const root = document.getElementById('card');
const send = (message) => window.parent.postMessage({ jsonrpc: '2.0', ...message }, '*');
const request = (method, params) =>
  new Promise((resolve, reject) => {
    const id = nextId;
    nextId += 1;
    pending.set(id, { resolve, reject });
    send({ id, method, params });
  });
const notify = (method, params) => send({ method, params });
const element = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
const resize = () =>
  notify('ui/notifications/size-changed', {
    width: document.documentElement.scrollWidth,
    height: document.documentElement.scrollHeight,
  });
const show = (...nodes) => {
  root.replaceChildren(...nodes);
  resize();
};
const status = (text, kind) => element('p', 'status ' + kind, text);
const RETRYABLE = ['not_sent', 'clock_uncertain', 'unknown'];
const ENDED = ['emergency_stop', 'not_asking'];
const outcomeOf = (card, next, outcomes) => {
  if (card && card.kind === 'decided') return { text: outcomes[card.outcome], kind: 'done', retry: false };
  if (card && card.kind === 'outcome_unknown') return { text: outcomes.outcome_unknown, kind: 'warn', retry: false };
  if (card && card.kind === 'not_decided' && card.reason === 'above_cap' && next) return { text: outcomes.above_cap, kind: 'warn', retry: false };
  if (card && card.kind === 'not_decided' && ENDED.includes(card.reason)) return { text: outcomes[card.reason], kind: 'warn', retry: false };
  if (card && card.kind === 'not_decided' && RETRYABLE.includes(card.reason)) return { text: outcomes.retry, kind: 'warn', retry: true };
  return { text: next ? outcomes.not_decided : outcomes.nothing_decided, kind: 'warn', retry: false };
};
const answer = async (card, decision, buttons, shown) => {
  for (const button of buttons) button.disabled = true;
  let outcome;
  try {
    const result = await request('tools/call', {
      name: '${APP_CARD_ANSWER_TOOL}',
      arguments: {
        card: card.token,
        actionId: card.actionId,
        planDigest: card.planDigest,
        materialDigest: card.materialDigest,
        decision,
      },
    });
    const structured = result && result.structuredContent;
    outcome = outcomeOf(structured && structured.card, structured && structured.next, card.outcomes);
  } catch {
    outcome = { text: card.outcomes.retry, kind: 'warn', retry: true };
  }
  shown.replaceChildren(status(outcome.text, outcome.kind));
  if (outcome.retry) for (const button of buttons) button.disabled = false;
  resize();
};
const render = (result) => {
  const meta = result && result._meta;
  const card = meta && meta['${APP_CARD_META_KEY}'];
  if (!card) {
    show(status('Stendar shows no approval card for this result.', 'muted'));
    return;
  }
  const lines = element('dl', 'lines');
  for (const line of card.lines) {
    lines.append(element('dt', '', line.label), element('dd', '', line.value));
  }
  const outcome = element('div', 'outcome');
  const buttons = card.choices.map((choice) => {
    const button = element('button', choice.answer, choice.title);
    button.type = 'button';
    return button;
  });
  for (const [index, button] of buttons.entries()) {
    button.addEventListener('click', () => {
      void answer(card, card.choices[index].answer, buttons, outcome);
    });
  }
  const actions = element('div', 'actions');
  actions.append(...buttons);
  show(
    element('p', 'eyebrow', card.heading),
    element('h1', '', card.title),
    lines,
    element('p', '', card.consequences),
    element('p', 'muted', card.feeExplanation),
    element('p', 'muted', card.expiry),
    element('p', 'notice', card.notice),
    actions,
    outcome,
  );
};
window.addEventListener('message', (event) => {
  if (event.source !== window.parent) return;
  const message = event.data;
  if (!message || message.jsonrpc !== '2.0') return;
  if (message.method === undefined && pending.has(message.id)) {
    const waiting = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) waiting.reject(message.error);
    else waiting.resolve(message.result);
    return;
  }
  if (message.method === 'ui/notifications/tool-result') render(message.params);
});
request('ui/initialize', {
  protocolVersion: '2026-01-26',
  appCapabilities: {},
  clientInfo: { name: 'stendar-approval-card', version: '1.0.0' },
}).then(
  () => notify('ui/notifications/initialized', {}),
  () => show(status('This app could not show the approval card.', 'warn')),
);
`;

const APP_STYLE = `
:root { color-scheme: light dark; --ink: #1b1d21; --muted: #5b616b; --line: #d9dce1; --accent: #1f6feb; --warn: #9a3412; --ok: #166534; --surface: #ffffff; }
@media (prefers-color-scheme: dark) { :root { --ink: #e8eaed; --muted: #a3a9b3; --line: #3a3f47; --accent: #58a6ff; --warn: #fdba74; --ok: #86efac; --surface: #16181c; } }
body { margin: 0; padding: 16px; font: 14px/1.45 system-ui, sans-serif; color: var(--ink); background: var(--surface); }
h1 { font-size: 17px; margin: 2px 0 12px; }
.eyebrow { margin: 0; font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
.lines { display: grid; grid-template-columns: max-content 1fr; gap: 4px 12px; margin: 0 0 12px; }
.lines dt { color: var(--muted); }
.lines dd { margin: 0; overflow-wrap: anywhere; }
p { margin: 0 0 8px; }
.muted { color: var(--muted); }
.notice { margin-top: 12px; }
.actions { display: flex; gap: 8px; margin-top: 12px; }
button { font: inherit; padding: 6px 16px; border-radius: 6px; border: 1px solid var(--line); background: transparent; color: var(--ink); cursor: pointer; }
button.approve { background: var(--accent); border-color: var(--accent); color: #ffffff; }
button:disabled { opacity: 0.5; cursor: default; }
.status { margin-top: 12px; font-weight: 600; }
.status.muted { color: var(--muted); font-weight: 400; }
.status.done { color: var(--ok); }
.status.warn { color: var(--warn); }
`;

export const APP_CARD_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Stendar approval card</title>
<style>${APP_STYLE}</style>
</head>
<body>
<main id="card"><p class="status">Loading the approval card.</p></main>
<script>${APP_SCRIPT}</script>
</body>
</html>
`;
