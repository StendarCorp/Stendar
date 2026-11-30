import { describe, expect, it } from 'vitest';
import { GROUPED_RECOVERY_CODE, SECRET_FORMS } from '../src/secret-forms.js';

describe('SECRET_FORMS', () => {
  it('holds no form that is case-insensitive in Unicode mode, where the long s and the Kelvin sign fold into ASCII word characters', () => {
    expect(
      Object.entries(SECRET_FORMS)
        .filter(([, form]) => form.ignoreCase && form.unicode)
        .map(([name]) => name),
    ).toEqual([]);
  });
});

describe('GROUPED_RECOVERY_CODE', () => {
  it('matches a whole code of five groups of four Crockford digits', () => {
    expect(GROUPED_RECOVERY_CODE.test('0123-4567-89AB-CDEF-GHJK')).toBe(true);
  });

  it.each([
    ['a code in lower case', '0123-4567-89ab-cdef-ghjk'],
    ['a compact code', '0123456789ABCDEFGHJK'],
    ['a code with a letter the alphabet leaves out', '0123-4567-89AB-CDEF-GHJL'],
    ['a code inside other text', 'code 0123-4567-89AB-CDEF-GHJK'],
    ['a code with a sixth group', '0123-4567-89AB-CDEF-GHJK-MNPQ'],
  ])('refuses %s', (_name, code) => {
    expect(GROUPED_RECOVERY_CODE.test(code)).toBe(false);
  });
});
