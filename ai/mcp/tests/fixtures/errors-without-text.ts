import { registerHooks } from 'node:module';

const holdTermination = `export const holdTermination = () => { throw Object.create(null); };`;

if (process.env.FAILS_WITHOUT_TEXT_AT === 'request') {
  globalThis.Request = new Proxy(Request, {
    construct: () => {
      throw Object.create(null);
    },
  });
} else {
  registerHooks({
    load: (url, context, nextLoad) =>
      url.endsWith('/control/dist/resources/termination.js')
        ? { format: 'module', shortCircuit: true, source: holdTermination }
        : nextLoad(url, context),
  });
}
