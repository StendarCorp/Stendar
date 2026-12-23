import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cachedJar, relevantSpecifications, specificationFor } from '../../formal/check.ts';
import { driftProblem, MODELS } from '../../formal/drift.ts';
import { isolatedChildEnvironment } from '../isolated-home.ts';
import { pinnedTool } from '../pinned-tool.ts';
import { noProxies, releaseHost } from '../release-host.ts';

const root = resolve(import.meta.dirname, '..', '..');

const pathOf = (model: string): string => {
  const entry = MODELS.find((candidate) => candidate.model.endsWith(model));
  const path = entry?.paths[0];
  if (path === undefined) throw new Error(`no modelled path for ${model}`);
  return path;
};

describe('the formal models and the code each one describes', () => {
  it('accepts a newly registered counterexample only for the invariant TLC actually violates', async ({
    onTestFinished,
  }) => {
    const dir = mkdtempSync(resolve(tmpdir(), 'stendar-counterexample-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const name = 'repro-new-pairing';
    const formal = resolve(dir, 'formal');
    mkdirSync(resolve(formal, 'configs'), { recursive: true });
    mkdirSync(resolve(dir, 'scripts/security'), { recursive: true });
    for (const file of [
      'formal/check.ts',
      'formal/drift.ts',
      'formal/Pairing.tla',
      'scripts/security/download-attempt.ts',
      'scripts/security/network-settings.ts',
      'scripts/security/pinned-download.ts',
      'scripts/security/download-limits.json',
    ])
      copyFileSync(resolve(root, file), resolve(dir, file));
    copyFileSync(
      resolve(root, 'formal/configs/repro-pairing-phone-count.cfg'),
      resolve(formal, 'configs', name + '.cfg'),
    );
    const jar = pinnedTool('tla2tools');
    const check = (property: string) => {
      const model = {
        model: 'formal/Pairing.tla',
        paths: [],
        configurations: [name],
        violations: { [name]: property },
      };
      writeFileSync(resolve(formal, 'models.json'), JSON.stringify([model]));
      return spawnSync(process.execPath, ['check.ts', name], {
        cwd: formal,
        encoding: 'utf8',
        env: { ...isolatedChildEnvironment(), PATH: process.env.PATH, STENDAR_TLA2TOOLS_JAR: jar },
      });
    };
    const match = check('GuessesWithinAttempts');
    expect(match.status, match.stdout + match.stderr).toBe(0);
    const mismatch = check('TypeOK');
    expect(mismatch.status).toBe(1);
    expect(mismatch.stdout).toContain(
      'expected TypeOK to be violated, got: Error: Invariant GuessesWithinAttempts',
    );
  });

  it('downloads the model checker beside what an interrupted download left, and leaves nothing else', async ({
    onTestFinished,
  }) => {
    const cache = mkdtempSync(resolve(tmpdir(), 'stendar-model-checker-'));
    onTestFinished(() => rmSync(cache, { recursive: true, force: true }));
    const jar = readFileSync(pinnedTool('tla2tools'));
    const host = await releaseHost('github.com', jar);
    const proxy = await host.httpProxy();
    const interrupted = `tla2tools-1.7.4.jar.${process.pid}.partial`;
    mkdirSync(resolve(cache, 'stendar'));
    writeFileSync(resolve(cache, 'stendar', interrupted), 'half of it');

    const path = await cachedJar({
      ...isolatedChildEnvironment(),
      ...noProxies,
      PATH: process.env.PATH,
      XDG_CACHE_HOME: cache,
      CURL_CA_BUNDLE: host.certificate,
      ALL_PROXY: proxy.address,
    });

    expect(readFileSync(path).equals(jar)).toBe(true);
    expect(proxy.asked).toEqual(['github.com:443']);
    expect(readdirSync(resolve(cache, 'stendar')).toSorted()).toEqual([
      'tla2tools-1.7.4.jar',
      interrupted,
    ]);
  });

  it('runs every configuration in formal/configs against the one model that lists it', () => {
    const configurations = readdirSync(resolve(root, 'formal/configs'))
      .filter((file) => file.endsWith('.cfg'))
      .map((file) => file.slice(0, -'.cfg'.length));

    expect(MODELS.flatMap(({ configurations: listed }) => [...listed]).toSorted()).toEqual(
      configurations.toSorted(),
    );

    for (const { model, configurations: listed } of MODELS)
      for (const name of listed) expect(specificationFor(name)).toBe(model.slice('formal/'.length));
  });

  it('refuses a configuration that no model lists', () => {
    expect(() => specificationFor('repro-not-listed')).toThrow(
      'formal/configs/repro-not-listed.cfg belongs to no model in formal/models.json',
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

  it('checks the money model for a change to the worker, restart classification, reconciliation, model or replay', () => {
    expect(
      [
        'control/src/coordination/action-worker.ts',
        'control/src/coordination/restart-classification.ts',
        'control/src/coordination/reconciliation.ts',
        'formal/MoneyActions.tla',
        'formal/conformance/interrupted.json',
      ].map((path) => relevantSpecifications([path]).has('MoneyActions.tla')),
    ).toEqual([true, true, true, true, true]);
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
