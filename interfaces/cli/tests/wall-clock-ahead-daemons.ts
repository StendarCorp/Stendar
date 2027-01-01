import childProcess from 'node:child_process';
import { createRequire, syncBuiltinESMExports } from 'node:module';

const wallClockAheadImport =
  '--import=data:text/javascript,const%20systemNow=Date.now;Date.now=()=>systemNow()+600000;';

export const launchDaemonsWithWallClockAhead = (
  stateDirectories: ReadonlySet<string>,
  compileCache?: string,
): void => {
  const daemonEntry =
    compileCache === undefined
      ? undefined
      : createRequire(import.meta.url).resolve('local-runtime');
  childProcess.spawn = new Proxy(childProcess.spawn, {
    apply: (target, receiver, call: unknown[]): unknown => {
      const [command, args, options] = call;
      if (
        command !== process.execPath ||
        !Array.isArray(args) ||
        typeof options !== 'object' ||
        options === null
      ) {
        return Reflect.apply(target, receiver, call);
      }
      const forwarded: readonly unknown[] = args;
      if (
        'cwd' in options &&
        typeof options.cwd === 'string' &&
        stateDirectories.has(options.cwd)
      ) {
        call[1] = [wallClockAheadImport, ...forwarded];
      }
      if (
        compileCache !== undefined &&
        forwarded[0] === daemonEntry &&
        'env' in options &&
        typeof options.env === 'object' &&
        options.env !== null
      ) {
        call[2] = { ...options, env: { ...options.env, NODE_COMPILE_CACHE: compileCache } };
      }
      return Reflect.apply(target, receiver, call);
    },
  });
  syncBuiltinESMExports();
};
