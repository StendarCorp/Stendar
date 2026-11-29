import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { Schema } from 'effect';

const repositoryRoot = resolve(import.meta.dirname, '..');

export const reasonedOwners = Schema.Array(
  Schema.Struct({ path: Schema.String, reason: Schema.String }),
);

const oxlintConfig = Schema.decodeUnknownSync(
  Schema.Struct({
    overrides: Schema.Array(
      Schema.Struct({ rules: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)) }),
    ),
  }),
  { onExcessProperty: 'preserve' },
);

const ruleSetting = Schema.decodeUnknownSync(
  Schema.Union([Schema.String, Schema.Tuple([Schema.String, Schema.Unknown])]),
);

export function ruleSettings<S extends Schema.Top & { readonly DecodingServices: never }>(
  rule: string,
  options: S,
): readonly S['Type'][] {
  const config = oxlintConfig(
    JSON.parse(readFileSync(join(repositoryRoot, '.oxlintrc.json'), 'utf8')),
  );
  const decodeOptions = Schema.decodeUnknownSync(options, { onExcessProperty: 'preserve' });
  return config.overrides.flatMap((override) => {
    const setting = override.rules?.[rule];
    if (setting === undefined) return [];
    const decoded = ruleSetting(setting);
    return typeof decoded === 'string' ? [] : [decodeOptions(decoded[1])];
  });
}

export function ruleOwners(rule: string): (typeof reasonedOwners)['Type'] {
  return ruleSettings(rule, Schema.Struct({ owners: Schema.optionalKey(reasonedOwners) })).flatMap(
    (options) => options.owners ?? [],
  );
}
