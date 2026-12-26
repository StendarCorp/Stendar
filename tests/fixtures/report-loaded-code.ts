import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

const loaded: string[] = [];

const releaseProgram = `export const isSea = () => true;
export const getAsset = () => { throw new Error('No assets'); };`;

registerHooks({
  resolve: (specifier, context, nextResolve) =>
    process.env.RUN_AS_RELEASE !== undefined && specifier === 'node:sea'
      ? {
          url: `data:text/javascript,${encodeURIComponent(releaseProgram)}`,
          format: 'module',
          shortCircuit: true,
        }
      : nextResolve(specifier, context),
  load: (url, context, nextLoad) => {
    const result = nextLoad(url, context);
    if (url.startsWith('file:')) {
      loaded.push(`loaded ${Buffer.byteLength(result.source ?? '')} ${fileURLToPath(url)}\n`);
    }
    return result;
  },
});

process.stdout.write = new Proxy(process.stdout.write, {
  apply: (write, stdout, args): unknown => {
    if (String(args[0]).includes('"tools":[')) {
      process.stderr.write(`${loaded.join('')}loaded all\n`);
    }
    return Reflect.apply(write, stdout, args);
  },
});
