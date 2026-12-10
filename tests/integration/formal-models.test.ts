import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  relevantSpecifications,
  reproducedViolations,
  specificationFor,
} from '../../formal/check.ts';
import { driftProblem, MODELS } from '../../formal/drift.ts';

const root = resolve(import.meta.dirname, '..', '..');

const pathOf = (model: string): string => {
  const entry = MODELS.find((candidate) => candidate.model.endsWith(model));
  const path = entry?.paths[0];
  if (path === undefined) throw new Error(`no modelled path for ${model}`);
  return path;
};

describe('the formal models and the code each one describes', () => {
  it('runs every configuration in formal/configs against the one model that lists it', () => {
    const configurations = readdirSync(resolve(root, 'formal/configs'))
      .filter((file) => file.endsWith('.cfg'))
      .map((file) => file.slice(0, -'.cfg'.length));

    expect(MODELS.flatMap(({ configurations: listed }) => [...listed]).toSorted()).toEqual(
      configurations.toSorted(),
    );

    const owners = (name: string) =>
      MODELS.filter(({ configurations: listed }) => listed.some((entry) => entry === name)).map(
        ({ model }) => model.slice('formal/'.length),
      );

    expect(configurations.map((name) => [name, owners(name)])).toEqual(
      configurations.map((name) => [name, [specificationFor(name)]]),
    );
  });

  it('enables the exact invariant that TLC must violate in each reproduction configuration', () => {
    const directory = resolve(root, 'formal/configs');
    const reproductions = readdirSync(directory).filter(
      (file) => file.startsWith('repro-') && file.endsWith('.cfg'),
    );
    expect(Object.keys(reproducedViolations).toSorted()).toEqual(
      reproductions.map((file) => file.slice(0, -4)).toSorted(),
    );
    for (const [name, invariant] of Object.entries(reproducedViolations)) {
      const configuration = readFileSync(resolve(directory, name + '.cfg'), 'utf8');
      const block = /^INVARIANTS?[ \t]*\n((?:[ \t]+\w+[ \t]*(?:\n|$))+)/mu.exec(configuration);
      expect(block?.[1]?.trim().split(/\s+/u), name).toContain(invariant);
    }
  });

  it('refuses a configuration that no model lists', () => {
    expect(() => specificationFor('repro-not-listed')).toThrow(
      'formal/configs/repro-not-listed.cfg belongs to no model in formal/drift.ts',
    );
  });

  it('checks only the model whose code a change touches, every model for a change under formal/, and none otherwise', () => {
    expect([
      [...relevantSpecifications([pathOf('Pairing.tla')])],
      [...relevantSpecifications([pathOf('MoneyActions.tla')])],
      [...relevantSpecifications(['formal/configs/pairing.cfg'])].toSorted(),
      [...relevantSpecifications(['docs/README.md'])],
    ]).toEqual([['Pairing.tla'], ['MoneyActions.tla'], ['MoneyActions.tla', 'Pairing.tla'], []]);
  });

  it('reports a change to the code of one model that leaves that model unchanged, even when another model changed', () => {
    const problem = driftProblem({
      changedPaths: [pathOf('Pairing.tla'), 'formal/MoneyActions.tla'],
      commitMessages: ['fix: a change'],
    });

    expect(problem).toContain(`This change touches modelled code but not formal/Pairing.tla:`);
    expect(problem).not.toContain('but not formal/MoneyActions.tla');
  });

  it('accepts a change to modelled code that changes its model, or that says why the model still holds', () => {
    expect([
      driftProblem({
        changedPaths: [pathOf('Pairing.tla'), 'formal/Pairing.tla'],
        commitMessages: ['fix: a change'],
      }),
      driftProblem({
        changedPaths: [pathOf('MoneyActions.tla')],
        commitMessages: ['fix: a change\n\nModel-Unchanged: renames a local variable'],
      }),
    ]).toEqual([null, null]);
  });
});
