import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { webRequest } from '@stendar/control/resources/web-request';
import { STENDAR_OPERATED_RELAY_URL } from '@stendar/control/authority/messaging';

import {
  checkPhonePage,
  fetchPageFile,
} from '../../interfaces/cli/src/integration/phone-page-check.ts';
import { expectedPhonePageOf } from '../../interfaces/cli/src/integration/release-stamp.ts';

const site = 'docs/dist';
const mirrors = readdirSync(site, { recursive: true, encoding: 'utf8' }).filter((file) =>
  file.endsWith('.md'),
);
if (mirrors.length === 0) throw new Error('No built Markdown pages found');

const phone = await checkPhonePage({
  relayUrl: STENDAR_OPERATED_RELAY_URL,
  expected: expectedPhonePageOf(readFileSync('apps/phone-page/dist/page.sha256', 'utf8')),
  fetchFile: fetchPageFile,
});
console.log('Hosted phone page', phone);
if (phone.kind !== 'match') process.exitCode = 1;

const normalize = (body: string) => body.replaceAll('\r\n', '\n');
for (const file of ['llms.txt', ...mirrors]) {
  const url = new URL(file.replaceAll('\\', '/'), 'https://docs.stendar.com/');
  const local = readFileSync(join(site, file), 'utf8');
  try {
    const response = await webRequest(url, {
      maximumBytes: 4 * 1024 * 1024,
      headers: { 'cache-control': 'no-cache', pragma: 'no-cache' },
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
    const issues: string[] = [];
    const type = response.headers.get('content-type') ?? '';
    if (file.endsWith('.md') && !/^text\/markdown;\s*charset=utf-8$/iu.test(type)) {
      issues.push(`Content-Type: ${type}`);
    }
    if (normalize(await response.text()) !== normalize(local)) issues.push('content differs');
    if (issues.length) throw new Error(issues.join(', '));
  } catch (error) {
    process.exitCode = 1;
    console.error(url.href, error instanceof Error ? error.message : error);
  }
}
console.log(`Compared llms.txt and ${mirrors.length} Markdown pages.`);
