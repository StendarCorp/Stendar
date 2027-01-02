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
      Schema.Struct({
        files: Schema.optionalKey(Schema.Array(Schema.String)),
        rules: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
      }),
    ),
  }),
  { onExcessProperty: 'preserve' },
);

function overridesOf(rule: string) {
  const config = oxlintConfig(
    JSON.parse(readFileSync(join(repositoryRoot, '.oxlintrc.json'), 'utf8')),
  );
  return config.overrides.filter((override) => override.rules?.[rule] !== undefined);
}

const ruleSetting = Schema.decodeUnknownSync(
  Schema.Union([Schema.String, Schema.Tuple([Schema.String, Schema.Unknown])]),
);

export function ruleSettings<S extends Schema.Top & { readonly DecodingServices: never }>(
  rule: string,
  options: S,
): readonly S['Type'][] {
  const decodeOptions = Schema.decodeUnknownSync(options, { onExcessProperty: 'preserve' });
  return overridesOf(rule).flatMap((override) => {
    const decoded = ruleSetting(override.rules?.[rule]);
    return typeof decoded === 'string' ? [] : [decodeOptions(decoded[1])];
  });
}

export function ruleFiles(rule: string): readonly string[] {
  return overridesOf(rule).flatMap((override) => override.files ?? []);
}

const decodeReasonedOwners = Schema.decodeUnknownSync(reasonedOwners);

function listedModules(rule: string, key: string): (typeof reasonedOwners)['Type'] {
  return ruleSettings(rule, Schema.Record(Schema.String, Schema.Unknown)).flatMap((options) => {
    const listed: unknown = options[key];
    return listed === undefined ? [] : decodeReasonedOwners(listed);
  });
}

export const ruleOwners = (rule: string): (typeof reasonedOwners)['Type'] =>
  listedModules(rule, 'owners');

export const ruleGuards = (rule: string): (typeof reasonedOwners)['Type'] =>
  listedModules(rule, 'guards');

const ruleConnectionList = Schema.Struct({
  connections: Schema.Array(
    Schema.Struct({ path: Schema.String, declaration: Schema.String, reason: Schema.String }),
  ),
});

export const ruleConnections = (rule: string) =>
  ruleSettings(rule, ruleConnectionList).flatMap(({ connections }) => connections);
