import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

process.env.XDG_CONFIG_HOME = fileURLToPath(new URL('config/', import.meta.url));
process.env.CLAUDECODE = '1';

const [, , command] = process.argv;
if (command !== undefined && ['build', 'dev', 'preview'].includes(command)) {
  appendFileSync(new URL('commands', import.meta.url), `${command}\n`);
}

globalThis.fetch = (input) => {
  const url = new URL(input instanceof Request ? input.url : input);
  appendFileSync(new URL('attempts', import.meta.url), `${url.origin}\n`);
  return Promise.resolve(new Response(null, { status: 204 }));
};
