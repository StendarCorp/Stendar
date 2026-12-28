import page from '#approval-card-page' with { type: 'json' };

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
<script>${page.script}</script>
</body>
</html>
`;
