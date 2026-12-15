import { readFileSync } from 'node:fs';
import {
  CoinbaseFixtureConfigurationSchema,
  openCoinbaseExchange,
} from '@stendar/verification-venue/coinbase';
import { Effect } from 'effect';

import {
  clockDisagreement,
  FakeCoinbaseFrontConfigurationSchema,
  readConfigurationFile,
} from './configuration.js';
import { dropPrivileges } from './privilege.js';
import { bindFakeCoinbase } from './server.js';

const [configurationPath] = process.argv.slice(2);
if (configurationPath === undefined) {
  process.stderr.write('the fake Coinbase front needs a configuration path\n');
  process.exit(64);
}

const configuration = readConfigurationFile({
  schema: FakeCoinbaseFrontConfigurationSchema,
  text: readFileSync(configurationPath, 'utf8'),
  path: configurationPath,
});

const disagreement = clockDisagreement({ plannedAt: configuration.plannedAt, now: Date.now() });
if (disagreement !== undefined) {
  process.stderr.write(`the fake Coinbase front will not start: ${disagreement}\n`);
  process.exit(74);
}

const bound = await bindFakeCoinbase({
  bindAddress: configuration.bindAddress,
  port: configuration.port,
  certificatePem: readFileSync(configuration.certificatePath, 'utf8'),
  privateKeyPem: readFileSync(configuration.privateKeyPath, 'utf8'),
});

dropPrivileges({ uid: configuration.uid, gid: configuration.gid });

const exchange = await Effect.runPromise(
  openCoinbaseExchange({
    stateDirectory: configuration.stateDirectory,
    configuration: readConfigurationFile({
      schema: CoinbaseFixtureConfigurationSchema,
      text: readFileSync(configuration.exchangeConfigurationPath, 'utf8'),
      path: configuration.exchangeConfigurationPath,
    }),
    clock: () => new Date(),
  }),
);

bound.answerFrom({
  exchange,
  onDiagnostic: (diagnostic) => {
    process.stderr.write(`${JSON.stringify(diagnostic)}\n`);
  },
});

process.stdout.write(
  `${JSON.stringify({ kind: 'listening', port: bound.port, pid: process.pid })}\n`,
);

await new Promise<void>((resolve) => {
  process.stdin.on('data', () => undefined);
  process.stdin.once('end', resolve);
  process.stdin.once('close', resolve);
  process.stdin.once('error', resolve);
  process.stdin.resume();
});

await bound.close();
await Effect.runPromise(exchange.close());
