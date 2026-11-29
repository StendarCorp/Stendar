import { expect, it } from 'vitest';
import { openChromePage } from '../../chrome.js';

it('stalls in a page evaluation', async () => {
  const page = await openChromePage({ profilePrefix: 'stendar-failure-report-' });
  await page.navigate('about:blank');
  await expect(page.evaluate('new Promise(() => {})')).resolves.toBe(true);
});

it('fails an assertion with no browser step outstanding', async () => {
  const page = await openChromePage({ profilePrefix: 'stendar-failure-report-' });
  await page.navigate('about:blank');
  expect(await page.evaluate('1 + 1')).toBe(3);
});
