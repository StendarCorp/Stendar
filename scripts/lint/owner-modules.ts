import { dirname, relative, resolve, sep } from 'node:path';
import {
  firstOption,
  isJsonObject,
  stringArray,
  type Context,
  type JsonValue,
} from './plugin-api.ts';

const repositoryRoot = resolve(import.meta.dirname, '../..');

export const ownerModulesSchema = [
  {
    type: 'object',
    properties: {
      owners: { type: 'array', items: { type: 'string' }, uniqueItems: true },
    },
    required: ['owners'],
    additionalProperties: false,
  },
] as const;

export const reasonedOwners = {
  type: 'array',
  items: {
    type: 'object',
    properties: { path: { type: 'string' }, reason: { type: 'string', minLength: 1 } },
    required: ['path', 'reason'],
    additionalProperties: false,
  },
  uniqueItems: true,
} as const;

export const reasonedOwnerSchema = {
  type: 'object',
  properties: { owners: reasonedOwners },
  additionalProperties: false,
} as const;

export function listedOwner(owners: JsonValue | undefined, filename: string): boolean {
  const path = repositoryPath(filename);
  return (Array.isArray(owners) ? owners : []).some(
    (owner) => isJsonObject(owner) && owner.path === path,
  );
}

export function repositoryPath(filename: string): string {
  return relative(repositoryRoot, filename).split(sep).join('/');
}

export function importedSourceFile(specifier: unknown, importer: string): string | undefined {
  if (typeof specifier !== 'string' || !specifier.startsWith('.')) return undefined;
  return resolve(dirname(importer), specifier).replace(/\.js$/u, '.ts');
}

export function ownedByConfiguredModule(context: Context): boolean {
  const owners = stringArray(firstOption(context)?.owners) ?? [];
  return owners.includes(repositoryPath(context.filename));
}
