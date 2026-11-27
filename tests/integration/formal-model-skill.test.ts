import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { reproducedViolations } from '../../formal/check.ts';

const root = resolve(import.meta.dirname, '..', '..');

const configurationRows = (): readonly (readonly [string, string])[] => {
  const skill = readFileSync(resolve(root, '.agents/skills/formal-model/SKILL.md'), 'utf8');
  return [...skill.matchAll(/^\| `([a-z-]+)\.cfg` +\|[^|]*\| (.*?) +\|$/gmu)].map(
    ([, name, expected]) => [String(name), String(expected)] as const,
  );
};

describe('the formal-model skill configuration table', () => {
  it('names every configuration in formal/configs once each', () => {
    const configurations = readdirSync(resolve(root, 'formal/configs'))
      .filter((file) => file.endsWith('.cfg'))
      .map((file) => file.slice(0, -'.cfg'.length));

    expect(
      configurationRows()
        .map(([name]) => name)
        .toSorted(),
    ).toEqual(configurations.toSorted());
  });

  it('expects a violation for exactly the configurations the model check runs as reproductions, naming the same property', () => {
    const failing = Object.fromEntries(
      configurationRows().flatMap(([name, expected]) => {
        const property = /^`([A-Za-z]+)` fails$/u.exec(expected)?.[1];
        return property === undefined ? [] : [[name, property]];
      }),
    );

    expect(failing).toEqual(reproducedViolations);
  });
});
