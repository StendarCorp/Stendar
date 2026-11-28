export const pagePalette = {
  light: { paper: '#f6f5f1', ink: '#1d1c19', muted: '#5f5d56', line: '#d9d6cc', accent: '#1f5f4a' },
  dark: { paper: '#161614', ink: '#ecebe6', muted: '#a3a199', line: '#3a3934', accent: '#7cc7a6' },
} as const;

type Colour = keyof typeof pagePalette.light;

const colour = (name: Colour): string =>
  `light-dark(${pagePalette.light[name]}, ${pagePalette.dark[name]})`;

const rules: readonly (readonly [
  selector: string,
  declarations: Readonly<Record<string, string>>,
])[] = [
  [':root', { 'color-scheme': 'light dark', 'font-size': '100%' }],
  [
    'body',
    {
      margin: '0',
      background: colour('paper'),
      color: colour('ink'),
      'font-family': 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
      'line-height': '1.45',
      '-webkit-text-size-adjust': '100%',
    },
  ],
  [
    'header',
    {
      display: 'flex',
      'align-items': 'baseline',
      'justify-content': 'space-between',
      gap: '1rem',
      padding: 'max(1rem, env(safe-area-inset-top)) 1rem 0.75rem',
      'border-bottom': `1px solid ${colour('line')}`,
    },
  ],
  ['header h1', { margin: '0', 'font-size': '1.1rem', 'letter-spacing': '0.02em' }],
  [
    '#status',
    { margin: '0', color: colour('muted'), 'font-size': '0.9rem', 'text-align': 'right' },
  ],
  [
    'main',
    {
      'max-width': '40rem',
      margin: '0 auto',
      padding: '1rem 1rem max(2rem, env(safe-area-inset-bottom))',
    },
  ],
  ['h2', { 'font-size': '1.25rem', margin: '1.25rem 0 0.5rem' }],
  ['p', { margin: '0.5rem 0' }],
  ['code', { 'font-family': 'ui-monospace, Menlo, monospace', 'font-size': '0.95em' }],
  [
    'button',
    {
      font: 'inherit',
      'font-weight': '600',
      padding: '0.7rem 1.1rem',
      'margin-top': '0.75rem',
      'border-radius': '0.6rem',
      border: `1px solid ${colour('accent')}`,
      background: colour('accent'),
      color: colour('paper'),
    },
  ],
  [
    'button.quiet',
    { background: 'transparent', color: colour('accent'), 'margin-right': '0.5rem' },
  ],
  [
    'input',
    {
      font: 'inherit',
      width: '100%',
      'box-sizing': 'border-box',
      padding: '0.6rem',
      'border-radius': '0.5rem',
      border: `1px solid ${colour('line')}`,
      background: 'transparent',
      color: 'inherit',
    },
  ],
  [
    '#terminal-code',
    {
      'font-family': 'ui-monospace, Menlo, monospace',
      'font-size': '2rem',
      'letter-spacing': '0.12em',
      'text-align': 'center',
      margin: '1rem 0 0',
    },
  ],
  ['.notice', { color: colour('muted') }],
  ['.proposals', { 'list-style': 'none', margin: '0', padding: '0' }],
  ['.proposals li', { 'border-bottom': `1px solid ${colour('line')}` }],
  [
    '.proposals button',
    {
      width: '100%',
      'text-align': 'left',
      margin: '0',
      padding: '0.8rem 0',
      border: '0',
      'border-radius': '0',
      background: 'transparent',
      color: 'inherit',
      'font-weight': '400',
    },
  ],
  ['.proposals .when', { display: 'block', color: colour('muted'), 'font-size': '0.9rem' }],
  ['dl.terms', { margin: '0.75rem 0' }],
  ['dl.terms dt', { 'font-weight': '600', 'margin-top': '0.6rem' }],
  ['dl.terms dd', { margin: '0.1rem 0 0', 'overflow-wrap': 'anywhere' }],
  [
    'footer',
    {
      display: 'flex',
      gap: '1.25rem',
      'max-width': '40rem',
      margin: '0 auto',
      padding: '1rem 1rem max(1.5rem, env(safe-area-inset-bottom))',
      'font-size': '0.9rem',
    },
  ],
  ['footer a', { color: colour('muted') }],
];

export const pageStylesheet = (): string =>
  rules
    .map(
      ([selector, declarations]) =>
        `${selector} {\n${Object.entries(declarations)
          .map(([property, value]) => `  ${property}: ${value};\n`)
          .join('')}}\n`,
    )
    .join('');
