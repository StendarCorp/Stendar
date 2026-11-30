import { describe, expect, it } from 'vitest';
import { SECRET_FORMS } from '../src/secret-forms.js';

describe('SECRET_FORMS', () => {
  it('holds no form that is case-insensitive in Unicode mode, where the long s and the Kelvin sign fold into ASCII word characters', () => {
    expect(
      Object.entries(SECRET_FORMS)
        .filter(([, form]) => form.ignoreCase && form.unicode)
        .map(([name]) => name),
    ).toEqual([]);
  });
});
