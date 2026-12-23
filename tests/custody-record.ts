import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const recordCustody = (configDirectory: string): string => {
  const file = join(configDirectory, 'custody.json');
  const text = `${JSON.stringify({ version: 'custody.v1', mode: 'encrypted-file' })}\n`;
  mkdirSync(configDirectory, { recursive: true, mode: 0o700 });
  writeFileSync(file, text, { mode: 0o600 });
  chmodSync(file, 0o600);
  return text;
};
