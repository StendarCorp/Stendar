import { describe, expect, it } from 'vitest';
import { lintWorkspaceFixture } from '../workspace-fixture.js';

function lintFixture(parent: string, source: string) {
  return lintWorkspaceFixture({ parent, files: { 'shapes.ts': `${source}\n` } });
}

describe('integration: one table in the core package holds the secret forms', () => {
  it.each([
    [
      'a private key header in text',
      "export const leaks = (text: string) => text.includes('PRIVATE KEY');",
    ],
    ['a Stendar secret prefix', "export const prefix = 'stendar_mcp_';"],
    [
      'a Stendar secret prefix in an alternation',
      'export const shape = /stendar_(?:credential|agent)_\\w/u;',
    ],
    [
      'a Stendar secret prefix in a template',
      'export const line = (id: string) => `stendar_mcp_${id}`;',
    ],
    ['the recovery code alphabet as a class', 'export const shape = /^[0-9A-HJKMNP-TV-Z]{20}$/u;'],
    [
      'the recovery code alphabet spelled out',
      "export const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';",
    ],
    [
      'a Telegram bot token shape',
      "export const shape = new RegExp('[0-9]{5,16}:[A-Za-z0-9_-]{30}', 'u');",
    ],
    [
      'a Telegram bot token shape with other digit bounds',
      'export const shape = /\\d{8,10}:[\\w-]{35}/u;',
    ],
    [
      'a Telegram bot token shape with an unbounded bot id',
      "export const shape = new RegExp('[0-9]+:[A-Za-z0-9_-]{35}', 'u');",
    ],
  ])('rejects %s in product source', (_name, source) => {
    const result = lintFixture('control/src', source);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('secret-form-policy(one-owner)');
    expect(result.output).toContain('@stendar/core/secret-forms');
  });

  it('accepts product source that reads the forms from the table', () => {
    const result = lintFixture(
      'control/src',
      "import { SECRET_FORMS } from '@stendar/core/secret-forms';\nexport const leaks = (text: string) => SECRET_FORMS.privateKey.test(text);",
    );
    expect(result.status, result.output).toBe(0);
  });

  it('accepts product source that checks a whole bot token holds only URL path characters', () => {
    const result = lintFixture(
      'control/src',
      'export const pathSafe = (token: string) => /^[0-9]+:[A-Za-z0-9_-]+$/u.test(token);',
    );
    expect(result.status, result.output).toBe(0);
  });

  it('accepts product source that matches a clock time of digit groups', () => {
    const result = lintFixture(
      'control/src',
      'export const clock = /^[0-9]{2}:[0-9]{2}:[0-9]{2}$/u;',
    );
    expect(result.status, result.output).toBe(0);
  });

  it('accepts a test that states a secret form as evidence', () => {
    const result = lintFixture(
      'control/tests',
      'export const leaked = (text: string) => /PRIVATE KEY|stendar_mcp_/u.test(text);',
    );
    expect(result.status, result.output).toBe(0);
  });
});
