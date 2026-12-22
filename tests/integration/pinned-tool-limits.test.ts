import { describe, expect, it } from 'vitest';
import { downloadLimits } from '../../scripts/security/pinned-download.ts';
import { installPinnedGitleaks } from '../../scripts/security/pinned-gitleaks.ts';
import { gitleaksCheckout, gitleaksInstallStep } from '../gitleaks-fixture.ts';
import { isolatedChildEnvironment } from '../isolated-home.ts';

describe('the time a pinned tool may take', () => {
  it('ends an endless download before the test setup and the CI step run out of time', async () => {
    const endless = await gitleaksCheckout({
      answer: function sendForever(response) {
        response.write('x', (closed) => {
          if (!closed) setImmediate(sendForever, response);
        });
      },
    });
    const spare = downloadLimits.setupSeconds - downloadLimits.totalSeconds;
    const limits = { ...downloadLimits, totalSeconds: 1, setupSeconds: 1 + spare };
    endless.release.useIn(endless.repository, limits);

    await expect(
      installPinnedGitleaks({
        repository: endless.repository,
        setupSeconds: limits.setupSeconds,
        env: { ...isolatedChildEnvironment(), PATH: process.env.PATH },
      }),
    ).rejects.toThrow('it did not finish within 1 seconds');
    expect(gitleaksInstallStep().minutes * 60).toBeGreaterThanOrEqual(downloadLimits.setupSeconds);
  });
});
