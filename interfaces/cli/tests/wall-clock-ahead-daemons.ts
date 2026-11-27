import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

const wallClockAheadImport =
  '--import=data:text/javascript,const%20systemNow=Date.now;Date.now=()=>systemNow()+600000;';

const workingDirectoryOf = (options: unknown): unknown =>
  typeof options === 'object' && options !== null && 'cwd' in options ? options.cwd : undefined;

export const launchDaemonsWithWallClockAhead = (stateDirectories: ReadonlySet<string>): void => {
  childProcess.spawn = new Proxy(childProcess.spawn, {
    apply: (target, receiver, call: unknown[]): unknown => {
      const [command, args, options] = call;
      const stateDirectory = workingDirectoryOf(options);
      if (
        command !== process.execPath ||
        typeof stateDirectory !== 'string' ||
        !stateDirectories.has(stateDirectory) ||
        !Array.isArray(args)
      ) {
        return Reflect.apply(target, receiver, call);
      }
      const forwarded: readonly unknown[] = args;
      return Reflect.apply(target, receiver, [
        command,
        [wallClockAheadImport, ...forwarded],
        options,
      ]);
    },
  });
  syncBuiltinESMExports();
};
