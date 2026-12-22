import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

const loaded: { readonly file: string; readonly bytes: number }[] = [];

registerHooks({
  load: (url, context, nextLoad) => {
    const result = nextLoad(url, context);
    if (url.startsWith('file:')) {
      loaded.push({ file: fileURLToPath(url), bytes: Buffer.byteLength(result.source ?? '') });
    }
    return result;
  },
});

process.stdout.write = new Proxy(process.stdout.write, {
  apply: (write, stdout, args): unknown => {
    if (String(args[0]).includes('"tools":[')) {
      process.stderr.write(`${JSON.stringify({ loaded })}\n`);
    }
    return Reflect.apply(write, stdout, args);
  },
});
