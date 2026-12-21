import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path, { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { derivePackageExportMaps, deriveWorkspacePackages, isRecord } from './repository-facts.ts';

const maximumMemoizedVariants = 8;

type ObservationSignature = boolean | string | null;

interface ObservationSnapshot {
  readonly identity: string;
  readonly signatures: ReadonlyMap<string, ObservationSignature>;
}

interface PreviousResolutionSnapshot {
  readonly observations: ObservationSnapshot;
  readonly changedPaths: readonly string[];
}

export type ImportEdge =
  | {
      readonly kind: 'repository';
      readonly specifier: string;
      readonly resolvedFile: string;
      readonly reExportChain: readonly string[];
      readonly typeOnly: boolean;
    }
  | {
      readonly kind: 'external';
      readonly specifier: string;
      readonly packageName: string | undefined;
      readonly reExportChain: readonly string[];
      readonly typeOnly: boolean;
    }
  | {
      readonly kind: 'unresolved';
      readonly specifier: string;
      readonly importedName?: string | undefined;
      readonly reExportChain?: readonly string[];
      readonly typeOnly: boolean;
    }
  | { readonly kind: 'loader-escape'; readonly expression: string; readonly typeOnly: false }
  | {
      readonly kind: 'unprovable-base';
      readonly expression: string;
      readonly specifier: string;
      readonly typeOnly: false;
    }
  | { readonly kind: 'nonliteral-dynamic'; readonly expression: string; readonly typeOnly: boolean }
  | { readonly kind: 'path-literal'; readonly specifier: string; readonly line: number };

type StaticValue =
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'import'; readonly file: string; readonly exportName: string }
  | { readonly kind: 'array'; readonly elements: readonly StaticValue[] }
  | { readonly kind: 'object'; readonly properties: ReadonlyMap<string, StaticValue> };

interface StaticCall {
  readonly file: string;
  readonly line: number;
  readonly arguments: readonly StaticValue[];
}

interface StaticCallee {
  readonly name: string;
  readonly file: string;
}

interface MemoizedVariant {
  readonly records: ReadonlyMap<string, ObservationSignature>;
  readonly edges: ImportEdge[];
}

export interface TypeScriptImportResolutionMemo {
  readonly snapshots: Map<string, Map<string, MemoizedVariant[]>>;
}

type LockedExternalPackage = (input: {
  readonly packagePath: string;
  readonly specifier: string;
}) => string | undefined;

export interface TypeScriptImportResolverOptions {
  readonly repoRoot: string;
  readonly memo?: TypeScriptImportResolutionMemo | undefined;
  readonly dependencyRoot?: string | null | undefined;
  readonly previousSnapshot?: PreviousResolutionSnapshot | null | undefined;
  readonly lockedExternalPackage?: LockedExternalPackage | undefined;
}

export interface TypeScriptImportResolver {
  snapshotObservations(): ObservationSnapshot;
  implementedFunctionExportNames(file: string): Set<string>;
  staticCallsTo(request: {
    readonly files: readonly string[];
    readonly callee: StaticCallee;
  }): StaticCall[];
  resolve(file: string): ImportEdge[];
}

type ModuleKind = 'external' | 'outside' | 'repository';

type FileExists = (requested: string) => boolean;

type ReadDirectory = (
  rootDir: string,
  extensions: readonly string[],
  excludes: readonly string[] | undefined,
  includes: readonly string[],
  depth?: number,
) => string[];

interface FileSystemHost {
  readonly fileExists: (requested: string) => boolean;
  readonly readFile: (requested: string) => string | undefined;
  readonly directoryExists: (requested: string) => boolean;
  readonly getDirectories: (requested: string) => string[];
  readonly realpath: (requested: string) => string;
  readonly useCaseSensitiveFileNames: boolean;
  readonly getCurrentDirectory: () => string;
}

interface ObservedHost extends FileSystemHost {
  readonly readDirectory: ReadDirectory;
}

interface VirtualWorkspace {
  readonly realRoot: string;
  readonly manifest: string;
}

type VirtualRoots = ReadonlyMap<string, VirtualWorkspace>;

type VirtualMapping =
  | { readonly kind: 'manifest'; readonly content: string; readonly realPath: string }
  | { readonly kind: 'file'; readonly realPath: string };

type ObservationParameter = readonly string[] | number | null;

interface ObservedValues {
  readonly exists: boolean;
  readonly fileExists: boolean;
  readonly directoryExists: boolean;
  readonly getDirectories: string[];
  readonly realpath: string;
  readonly readDirectory: string[];
  readonly readFile: string | undefined;
}

type ObservationName = keyof ObservedValues;

interface Observation<Value> {
  readonly read: (requested: string, parameters: readonly ObservationParameter[]) => Value;
  readonly signature: (value: Value) => ObservationSignature;
  readonly readSignature: (
    requested: string,
    parameters: readonly ObservationParameter[],
  ) => ObservationSignature;
  readonly cached: boolean;
}

type ObservationRecords = Map<string, ObservationSignature>;

interface ObservationKey {
  readonly operationName: ObservationName;
  readonly target: string;
  readonly parameters: readonly ObservationParameter[];
}

interface ObservedFileSystem {
  readonly host: ObservedHost;
  readonly exists: FileExists;
  record<Value>(operation: () => Value): { value: Value; records: ObservationRecords };
  replay(records: ReadonlyMap<string, ObservationSignature>): void;
  holds(records: ReadonlyMap<string, ObservationSignature>): boolean;
  readonly signatures: Map<string, ObservationSignature>;
}

interface SemanticProgram {
  readonly program: ts.Program;
  readonly checker: ts.TypeChecker;
}

interface ResolutionContext {
  readonly optionsForFile: (file: string) => ts.CompilerOptions;
  readonly host: ObservedHost;
  readonly repoRoot: string;
  readonly sourceFiles: Map<string, ts.SourceFile>;
  readonly moduleFacts: Map<string, ModuleFacts>;
  readonly namedNodes: Map<string, NamedNode>;
  readonly semanticForFile: (file: string) => SemanticProgram;
  readonly lockedExternalPackage?: LockedExternalPackage | undefined;
}

interface ImportName {
  readonly name: string | null;
  readonly typeOnly: boolean;
}

interface ImportedBinding {
  readonly specifier: string;
  readonly importedName: string | null;
  readonly declaredLocally: false;
  readonly matchedUnresolved?: undefined;
  readonly typeOnly: boolean;
}

type LocalExportBinding =
  | ImportedBinding
  | {
      readonly declaredLocally: true;
      readonly matchedUnresolved?: undefined;
      readonly typeOnly: boolean;
    }
  | {
      readonly declaredLocally?: undefined;
      readonly matchedUnresolved: true;
      readonly typeOnly: boolean;
    };

interface ModuleExportEntry {
  readonly specifier: string;
  readonly typeOnly: boolean;
  readonly clause: ts.NamedExportBindings | undefined;
}

interface ModuleFacts {
  readonly ast: ts.SourceFile;
  readonly moduleExports: readonly ModuleExportEntry[];
  readonly localExportNames: readonly {
    readonly exportedName: string;
    readonly typeOnly: boolean;
  }[];
  readonly starExports: readonly ModuleExportEntry[];
  readonly directDeclarations: readonly ts.Statement[];
}

type TerminalTarget =
  | {
      readonly kind: 'external';
      readonly file?: string;
      readonly packageName: string | undefined;
      readonly identity: string;
      readonly typeOnly: boolean;
    }
  | {
      readonly kind: 'repository' | 'outside';
      readonly file: string;
      readonly packageName?: string | undefined;
      readonly identity: string;
      readonly typeOnly: boolean;
    };

type GraphTarget =
  | TerminalTarget
  | {
      readonly kind: 'state';
      readonly file: string;
      readonly exportedName: string;
      readonly identity?: undefined;
      readonly typeOnly: boolean;
    }
  | {
      readonly kind: 'unresolved';
      readonly specifier: string;
      readonly identity?: undefined;
      readonly typeOnly: boolean;
    }
  | {
      readonly kind: 'unresolved-name';
      readonly exportedName: string;
      readonly identity?: undefined;
      readonly typeOnly: boolean;
    };

interface NamedNode {
  readonly mode: 'terminal' | 'explicit' | 'stars';
  readonly targets: readonly GraphTarget[];
}

interface GraphState {
  readonly file: string;
  readonly exportedName: string;
  readonly node: NamedNode;
}

interface NamedGraph {
  readonly states: ReadonlyMap<string, GraphState>;
  readonly results: ReadonlyMap<string, ReadonlyMap<string, TerminalTarget>>;
  readonly rootKey: string;
}

interface Destination {
  readonly file?: string | undefined;
  readonly originIdentity?: string;
  readonly externalPackageName?: string | undefined;
  readonly externalModuleIdentity?: string | undefined;
  readonly unresolvedSpecifier?: string;
  readonly unresolvedName?: string | undefined;
  readonly chain: readonly string[];
  readonly typeOnly: boolean;
}

interface SemanticDestination {
  readonly unresolvedName?: string | undefined;
  readonly kind?: 'external' | 'repository';
  readonly file?: string;
  readonly packageName?: string | undefined;
}

interface SemanticConfiguration {
  configured: SemanticProgram | null;
  readonly configuredRootNames: readonly string[];
  readonly configuredRootSet: ReadonlySet<string>;
  readonly compilerHost: ts.CompilerHost;
  readonly options: ts.CompilerOptions;
  previousProgram: ts.Program | undefined;
  programRecords: ObservationRecords;
  pristine: boolean;
  readonly isolated: Map<string, SemanticProgram>;
}

interface GraphTraceRequest {
  readonly graph: NamedGraph;
  readonly context: ResolutionContext;
  readonly typeOnly: boolean;
}

interface TraceItem {
  readonly file: string;
  readonly exportedName: string;
  readonly chain: readonly string[];
  readonly typeOnly: boolean;
  readonly visited: ReadonlySet<string>;
}

type Loader = { readonly kind: 'source-file' } | { readonly kind: 'unprovable-base' };

const observationNames: ReadonlySet<string> = new Set<ObservationName>([
  'exists',
  'fileExists',
  'directoryExists',
  'getDirectories',
  'realpath',
  'readDirectory',
  'readFile',
]);

class TypeScriptResolutionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'TypeScriptResolutionError';
  }
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function isObservationName(value: unknown): value is ObservationName {
  return typeof value === 'string' && observationNames.has(value);
}

function isObservationParameter(value: unknown): value is ObservationParameter {
  return (
    value === null ||
    typeof value === 'number' ||
    (isUnknownArray(value) && value.every((entry) => typeof entry === 'string'))
  );
}

function observationKey(key: string): ObservationKey {
  const parsed: unknown = JSON.parse(key);
  if (isUnknownArray(parsed)) {
    const [operationName, target, parameters] = parsed;
    if (
      isObservationName(operationName) &&
      typeof target === 'string' &&
      isUnknownArray(parameters) &&
      parameters.every(isObservationParameter)
    ) {
      return { operationName, target, parameters };
    }
  }
  throw new TypeScriptResolutionError(`${key}: expected a file system observation`);
}

function observation<Value>(
  read: Observation<Value>['read'],
  signature: (value: Value) => ObservationSignature,
  cached: boolean,
): Observation<Value> {
  return {
    read,
    signature,
    readSignature: (requested, parameters) => signature(read(requested, parameters)),
    cached,
  };
}

function stringsParameter(
  parameter: ObservationParameter | undefined,
): readonly string[] | undefined {
  return typeof parameter === 'object' && parameter !== null ? parameter : undefined;
}

function numberParameter(parameter: ObservationParameter | undefined): number | undefined {
  return typeof parameter === 'number' ? parameter : undefined;
}

function requiredEntry<Key, Value>(map: ReadonlyMap<Key, Value>, key: Key): Value {
  const value = map.get(key);
  if (value === undefined) {
    throw new TypeScriptResolutionError(`${String(key)}: expected a recorded resolution state`);
  }
  return value;
}

function resolvedFile(file: string | undefined): string {
  if (file === undefined) throw new TypeScriptResolutionError('expected a resolved file');
  return file;
}

function resolutionError(error: unknown): TypeScriptResolutionError {
  return error instanceof TypeScriptResolutionError
    ? error
    : new TypeScriptResolutionError(error instanceof Error ? error.message : String(error), {
        cause: error,
      });
}

function repositoryPath(repoRoot: string, file: string): string {
  return relative(repoRoot, file).split(path.sep).join('/');
}

function findTsconfig(repoRoot: string, file: string, exists: FileExists): string | null {
  let directory = dirname(resolve(repoRoot, file));
  const boundary = resolve(repoRoot);
  while (directory === boundary || directory.startsWith(`${boundary}${path.sep}`)) {
    const candidate = join(directory, 'tsconfig.json');
    if (exists(candidate)) return candidate;
    if (directory === boundary) break;
    directory = dirname(directory);
  }
  return null;
}

const fileNotFoundDiagnosticCode = 6053;

function owningPackagePath(repoRoot: string, file: string, exists: FileExists): string | null {
  let directory = dirname(file);
  const boundary = resolve(repoRoot);
  while (directory.startsWith(`${boundary}${path.sep}`)) {
    if (exists(join(directory, 'package.json'))) return repositoryPath(boundary, directory);
    directory = dirname(directory);
  }
  return null;
}

function workspacePackagePaths(root: string): Set<string> {
  try {
    return new Set(
      deriveWorkspacePackages(root).map((entry) =>
        entry.path.replace(/^(?:\.\/)+/, '').replace(/\/+$/, ''),
      ),
    );
  } catch (error) {
    throw resolutionError(error);
  }
}

function extendedBases(configFile: string, host: ObservedHost): string[] {
  const config: unknown = ts.readConfigFile(configFile, host.readFile).config;
  const bases = isRecord(config) ? config.extends : undefined;
  if (typeof bases === 'string') return [bases];
  return isUnknownArray(bases)
    ? bases.filter((base): base is string => typeof base === 'string')
    : [];
}

function parseTsconfig(
  configFile: string,
  host: ObservedHost,
  toleratesMissingBases: () => boolean = () => false,
): ts.ParsedCommandLine {
  const parsed = ts.getParsedCommandLineOfConfigFile(
    configFile,
    {},
    {
      ...ts.sys,
      fileExists: host.fileExists,
      readFile: host.readFile,
      directoryExists: host.directoryExists,
      getDirectories: host.getDirectories,
      realpath: host.realpath,
      readDirectory: host.readDirectory,
      onUnRecoverableConfigFileDiagnostic(diagnostic: ts.Diagnostic): never {
        throw new TypeScriptResolutionError(
          ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
        );
      },
    },
  );
  if (!parsed) {
    throw new TypeScriptResolutionError(
      `${configFile}: TypeScript could not parse this configuration`,
    );
  }
  const missingBases = new Set(
    extendedBases(configFile, host).map((base) => `File '${base}' not found.`),
  );
  const missingBase = (diagnostic: ts.Diagnostic): boolean =>
    diagnostic.code === fileNotFoundDiagnosticCode &&
    missingBases.has(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
  const errors =
    parsed.errors.some(missingBase) && toleratesMissingBases()
      ? parsed.errors.filter((diagnostic) => !missingBase(diagnostic))
      : parsed.errors;
  if (errors.length) {
    throw new TypeScriptResolutionError(
      errors
        .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'))
        .join('\n'),
    );
  }
  return parsed;
}

export function workspaceVirtualRoots(repoRoot: string): Map<string, VirtualWorkspace> {
  const sourceExport = (packageRoot: string, target: string): string => {
    const match = /^\.\/dist\/(.+?)(\.d\.ts|\.js|\.d\.mts|\.mjs|\.d\.cts|\.cjs)$/.exec(target);
    const stem = match?.[1];
    const distExtension = match?.[2];
    if (stem === undefined || distExtension === undefined) return target;
    const preferredExtensions: readonly [string, ...string[]] =
      distExtension === '.d.mts' || distExtension === '.mjs'
        ? ['.mts']
        : distExtension === '.d.cts' || distExtension === '.cjs'
          ? ['.cts']
          : ['.ts', '.tsx', '.mts', '.cts'];
    if (stem.includes('*')) return `./src/${stem}${preferredExtensions[0]}`;
    for (const extension of preferredExtensions) {
      const candidate = `./src/${stem}${extension}`;
      if (existsSync(join(packageRoot, candidate))) return candidate;
    }
    return target;
  };
  const sourceExports = (packageRoot: string, value: unknown): unknown => {
    if (value === null) return null;
    if (typeof value === 'string') return sourceExport(packageRoot, value);
    if (Array.isArray(value)) return value.map((entry) => sourceExports(packageRoot, entry));
    if (typeof value !== 'object') {
      throw new Error(`${packageRoot}/package.json#exports: expected export targets`);
    }
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, sourceExports(packageRoot, entry)]),
    );
  };
  try {
    const exportsByName = new Map(
      derivePackageExportMaps(repoRoot).map((entry) => [
        entry.packageName,
        sourceExports(join(repoRoot, entry.packagePath), entry.exports),
      ]),
    );
    return new Map(
      deriveWorkspacePackages(repoRoot).map((entry) => [
        join(repoRoot, 'node_modules', ...entry.name.split('/')),
        {
          realRoot: join(repoRoot, entry.path),
          manifest: JSON.stringify({
            name: entry.name,
            type: 'module',
            exports: exportsByName.get(entry.name),
          }),
        },
      ]),
    );
  } catch (error) {
    throw resolutionError(error);
  }
}

function virtualMapping(virtualRoots: VirtualRoots, requested: string): VirtualMapping | null {
  for (const [virtualRoot, workspace] of virtualRoots) {
    const manifestPath = join(workspace.realRoot, 'package.json');
    if (requested === join(virtualRoot, 'package.json') || requested === manifestPath) {
      return {
        kind: 'manifest',
        content: workspace.manifest,
        realPath: manifestPath,
      };
    }
    if (requested === virtualRoot || requested.startsWith(`${virtualRoot}${path.sep}`)) {
      return {
        kind: 'file',
        realPath: join(workspace.realRoot, relative(virtualRoot, requested)),
      };
    }
  }
  return null;
}

function resolvedVirtualMapping(
  virtualRoots: VirtualRoots,
  requested: string,
): VirtualMapping | null {
  const mapping = virtualMapping(virtualRoots, requested);
  if (mapping) return mapping;
  const canonical = ts.sys.realpath?.(requested) ?? requested;
  if (canonical === requested) return null;
  return virtualMapping(virtualRoots, canonical);
}

export function moduleResolutionHost(repoRoot: string, virtualRoots: VirtualRoots): FileSystemHost {
  const virtualDirectories = new Set<string>();
  for (const virtualRoot of virtualRoots.keys()) {
    let directory = virtualRoot;
    while (directory.startsWith(join(repoRoot, 'node_modules'))) {
      virtualDirectories.add(directory);
      if (directory === join(repoRoot, 'node_modules')) break;
      directory = dirname(directory);
    }
  }
  const mappedPath = (requested: string): string => {
    const mapping = resolvedVirtualMapping(virtualRoots, requested);
    const mapped = mapping?.kind === 'file' ? mapping.realPath : requested;
    if (ts.sys.fileExists(mapped)) return mapped;
    if (mapped.endsWith('.ts')) {
      for (const extension of ['.tsx', '.mts', '.cts']) {
        const alternative = `${mapped.slice(0, -3)}${extension}`;
        if (ts.sys.fileExists(alternative)) return alternative;
      }
    }
    return mapped;
  };
  return {
    fileExists(requested: string): boolean {
      const mapping = resolvedVirtualMapping(virtualRoots, requested);
      if (mapping?.kind === 'manifest') return true;
      return ts.sys.fileExists(mappedPath(requested));
    },
    readFile(requested: string): string | undefined {
      const mapping = resolvedVirtualMapping(virtualRoots, requested);
      if (mapping?.kind === 'manifest') return mapping.content;
      return ts.sys.readFile(mappedPath(requested));
    },
    directoryExists(requested: string): boolean {
      if (virtualDirectories.has(requested)) return true;
      return ts.sys.directoryExists?.(mappedPath(requested)) ?? false;
    },
    getDirectories(requested: string): string[] {
      const directories = new Set(ts.sys.getDirectories?.(mappedPath(requested)) ?? []);
      for (const directory of virtualDirectories) {
        if (dirname(directory) === requested) directories.add(directory);
      }
      return [...directories];
    },
    realpath(requested: string): string {
      const mapping = resolvedVirtualMapping(virtualRoots, requested);
      if (mapping?.kind === 'manifest') return mapping.realPath;
      return ts.sys.realpath?.(mappedPath(requested)) ?? mappedPath(requested);
    },
    useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
    getCurrentDirectory(): string {
      return repoRoot;
    },
  };
}

function changedPathFilter(changedPaths: readonly string[]): (target: string) => boolean {
  const changed = new Set(changedPaths);
  const ancestors = new Set(['']);
  for (const changedPath of changed) {
    const parts = changedPath.split('/');
    for (let length = 1; length < parts.length; length += 1) {
      ancestors.add(parts.slice(0, length).join('/'));
    }
  }
  return (target: string): boolean => {
    if (ancestors.has(target) || changed.has(target)) return true;

    const parts = target.split('/');
    if (parts.includes('node_modules')) return true;
    for (let length = 1; length < parts.length; length += 1) {
      if (changed.has(parts.slice(0, length).join('/'))) return true;
    }
    return false;
  };
}

function observedFileSystem(
  repoRoot: string,
  baseHost: FileSystemHost,
  inherited: {
    readonly signatures: ReadonlyMap<string, ObservationSignature>;
    readonly changedPaths: readonly string[];
  } | null,
): ObservedFileSystem {
  const values: { readonly [Name in ObservationName]: Map<string, ObservedValues[Name]> } = {
    exists: new Map(),
    fileExists: new Map(),
    directoryExists: new Map(),
    getDirectories: new Map(),
    realpath: new Map(),
    readDirectory: new Map(),
    readFile: new Map(),
  };
  const signatures = new Map<string, ObservationSignature>();
  if (inherited) {
    const affected = changedPathFilter(inherited.changedPaths);
    for (const [key, signature] of inherited.signatures) {
      const { target } = observationKey(key);
      if (!affected(target)) signatures.set(key, signature);
    }
  }
  let recording: ObservationRecords | null = null;
  const location = (requested: string): string | null => {
    const candidate = relative(repoRoot, requested);
    return candidate.startsWith('..') || path.isAbsolute(candidate)
      ? null
      : candidate.split(path.sep).join('/');
  };
  const portablePath = (value: string): string => {
    const candidate = location(value);
    return candidate === null ? `outside:${value}` : `repository:${candidate}`;
  };
  const operations: { readonly [Name in ObservationName]: Observation<ObservedValues[Name]> } = {
    exists: observation(
      (requested) => existsSync(requested),
      (value) => value,
      true,
    ),
    fileExists: observation(
      (requested) => baseHost.fileExists(requested),
      (value) => value,
      true,
    ),
    directoryExists: observation(
      (requested) => baseHost.directoryExists(requested),
      (value) => value,
      true,
    ),
    getDirectories: observation(
      (requested) => baseHost.getDirectories(requested),
      (value) => value.map(portablePath).join('\0'),
      true,
    ),
    realpath: observation((requested) => baseHost.realpath(requested), portablePath, true),
    readDirectory: observation(
      (requested, parameters) =>
        ts.sys.readDirectory(
          requested,
          stringsParameter(parameters[0]),
          stringsParameter(parameters[1]),
          stringsParameter(parameters[2]),
          numberParameter(parameters[3]),
        ),
      (value) => value.map(portablePath).join('\0'),
      true,
    ),
    readFile: observation(
      (requested) => baseHost.readFile(requested),
      (value) => (value === undefined ? null : createHash('sha256').update(value).digest('base64')),
      false,
    ),
  };
  const observe = <Name extends ObservationName>(
    operationName: Name,
    requested: string,
    parameters: readonly (ObservationParameter | undefined)[] = [],
  ): ObservedValues[Name] => {
    const operation: Observation<ObservedValues[Name]> = operations[operationName];
    const cache: Map<string, ObservedValues[Name]> = values[operationName];
    const target = location(requested);
    const portableParameters = parameters.map((parameter) => parameter ?? null);
    const key = JSON.stringify([operationName, target ?? requested, portableParameters]);
    let value: ObservedValues[Name];
    const cachedValue = operation.cached ? cache.get(key) : undefined;
    if (cachedValue !== undefined) value = cachedValue;
    else {
      value = operation.read(requested, portableParameters);
      if (operation.cached) cache.set(key, value);
    }
    if (recording && target !== null) {
      let signature = signatures.get(key);
      if (signature === undefined) {
        signature = operation.signature(value);
        signatures.set(key, signature);
      }
      recording.set(key, signature);
    }
    return value;
  };
  const currentSignature = (key: string): ObservationSignature => {
    let signature = signatures.get(key);
    if (signature === undefined) {
      const { operationName, target, parameters } = observationKey(key);
      signature = operations[operationName].readSignature(
        join(repoRoot, ...target.split('/')),
        parameters,
      );
      signatures.set(key, signature);
    }
    return signature;
  };
  return {
    host: {
      ...baseHost,
      fileExists: (requested) => observe('fileExists', requested),
      readFile: (requested) => observe('readFile', requested),
      directoryExists: (requested) => observe('directoryExists', requested),
      getDirectories: (requested) => observe('getDirectories', requested),
      realpath: (requested) => observe('realpath', requested),
      readDirectory: (requested, extensions, excludes, includes, depth) =>
        observe('readDirectory', requested, [extensions, excludes, includes, depth]),
    },
    exists: (requested) => observe('exists', requested),
    record<Value>(operation: () => Value): { value: Value; records: ObservationRecords } {
      const outer = recording;
      const records: ObservationRecords = new Map();

      recording = records;
      try {
        return { value: operation(), records };
      } finally {
        recording = outer;
        if (outer) for (const [key, signature] of records) outer.set(key, signature);
      }
    },
    replay(records: ReadonlyMap<string, ObservationSignature>): void {
      if (!recording) return;
      for (const [key, signature] of records) recording.set(key, signature);
    },
    holds(records: ReadonlyMap<string, ObservationSignature>): boolean {
      for (const [key, signature] of records) {
        if (currentSignature(key) !== signature) return false;
      }
      return true;
    },
    signatures,
  };
}

function configurationHost(
  host: ObservedHost,
  repoRoot: string,
  dependencyRoot: string | null,
): ObservedHost {
  if (!dependencyRoot) return host;
  const installedPath = (requested: string): string | null => {
    const location = relative(repoRoot, requested);
    if (location.startsWith('..') || path.isAbsolute(location)) return null;
    return location.split(path.sep).includes('node_modules')
      ? join(dependencyRoot, location)
      : null;
  };
  const installed = (requested: string, exists: FileExists): string | null => {
    const candidate = installedPath(requested);
    return candidate !== null && exists(candidate) ? candidate : null;
  };
  const installedFile = (requested: string): string | null =>
    host.fileExists(requested) ? null : installed(requested, ts.sys.fileExists);
  const installedDirectory = (requested: string): string | null =>
    host.directoryExists(requested) ? null : installed(requested, ts.sys.directoryExists);
  return {
    ...host,
    fileExists: (requested) => host.fileExists(requested) || installedFile(requested) !== null,
    readFile: (requested) => {
      const candidate = installedFile(requested);
      return candidate === null ? host.readFile(requested) : ts.sys.readFile(candidate);
    },
    directoryExists: (requested) =>
      host.directoryExists(requested) || installedDirectory(requested) !== null,
    realpath: (requested) => {
      const candidate = installedFile(requested) ?? installedDirectory(requested);
      return candidate === null
        ? host.realpath(requested)
        : (ts.sys.realpath?.(candidate) ?? candidate);
    },
  };
}

function resolutionIdentity(
  repoRoot: string,
  virtualRoots: VirtualRoots,
  dependencyRoot: string | null,
): string {
  return JSON.stringify([
    dependencyRoot ?? null,
    [...virtualRoots].map(([virtualRoot, workspace]) => [
      repositoryPath(repoRoot, virtualRoot),
      repositoryPath(repoRoot, workspace.realRoot),
      workspace.manifest,
    ]),
  ]);
}

export function createTypeScriptImportResolutionMemo(): TypeScriptImportResolutionMemo {
  return { snapshots: new Map() };
}

function builtinPackageName(specifier: string): string | null {
  return specifier.startsWith('node:') ? specifier : null;
}

function sourceFile(
  file: string,
  context: Pick<ResolutionContext, 'host' | 'sourceFiles'>,
): ts.SourceFile {
  const cached = context.sourceFiles.get(file);
  if (cached) return cached;
  const content = context.host.readFile(file) ?? readFileSync(file, 'utf8');
  const ast = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
  context.sourceFiles.set(file, ast);
  return ast;
}

function importNames(node: ts.ImportDeclaration): ImportName[] {
  if (!node.importClause) return [];
  const names: ImportName[] = [];
  if (node.importClause.name) {
    names.push({
      name: 'default',
      typeOnly: node.importClause.phaseModifier === ts.SyntaxKind.TypeKeyword,
    });
  }
  const bindings = node.importClause.namedBindings;
  if (bindings && ts.isNamespaceImport(bindings)) {
    names.push({
      name: null,
      typeOnly: node.importClause.phaseModifier === ts.SyntaxKind.TypeKeyword,
    });
  }
  if (bindings && ts.isNamedImports(bindings)) {
    for (const element of bindings.elements) {
      names.push({
        name: element.propertyName?.text ?? element.name.text,
        typeOnly:
          node.importClause.phaseModifier === ts.SyntaxKind.TypeKeyword || element.isTypeOnly,
      });
    }
  }
  return names;
}

function importIsTypeOnly(node: ts.ImportDeclaration): boolean {
  if (!node.importClause) return false;
  if (node.importClause.phaseModifier === ts.SyntaxKind.TypeKeyword) return true;
  const bindings = node.importClause.namedBindings;
  return (
    !!bindings &&
    ts.isNamedImports(bindings) &&
    bindings.elements.length > 0 &&
    bindings.elements.every((element) => element.isTypeOnly)
  );
}

function resolveModule({
  specifier,
  containingFile,
  context,
}: {
  readonly specifier: string;
  readonly containingFile: string;
  readonly context: ResolutionContext;
}): ts.ResolvedModuleFull | null {
  const result = ts.resolveModuleName(
    specifier,
    containingFile,
    context.optionsForFile(containingFile),
    context.host,
  ).resolvedModule;
  if (!result) return null;
  const resolvedFile = context.host.realpath(result.resolvedFileName);
  return { ...result, resolvedFileName: resolvedFile };
}

function lockedExternalName(specifier: string, file: string, context: ResolutionContext) {
  if (!context.lockedExternalPackage || !file.startsWith(`${context.repoRoot}${path.sep}`))
    return undefined;
  const options = context.optionsForFile(file);
  if (Object.hasOwn(options, 'baseUrl')) return undefined;
  for (const pattern of Object.keys(options.paths ?? {})) {
    const star = pattern.indexOf('*');
    if (
      star === -1
        ? pattern === specifier
        : specifier.startsWith(pattern.slice(0, star)) &&
          specifier.endsWith(pattern.slice(star + 1))
    )
      return undefined;
  }
  const packagePath = owningPackagePath(context.repoRoot, file, context.host.fileExists) ?? '';
  return context.lockedExternalPackage({ packagePath, specifier });
}

function bindingNameIncludes(bindingName: ts.BindingName, name: string): boolean {
  if (ts.isIdentifier(bindingName)) return bindingName.text === name;
  return bindingName.elements.some(
    (element) => !ts.isOmittedExpression(element) && bindingNameIncludes(element.name, name),
  );
}

function declarationsForName(ast: ts.SourceFile, name: string): ts.Statement[] {
  const declarations: ts.Statement[] = [];
  for (const statement of ast.statements) {
    if (
      (ts.isClassDeclaration(statement) ||
        ts.isFunctionDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement) ||
        ts.isEnumDeclaration(statement) ||
        ts.isModuleDeclaration(statement)) &&
      statement.name?.text === name
    ) {
      declarations.push(statement);
    }
    if (
      ts.isVariableStatement(statement) &&
      statement.declarationList.declarations.some((declaration) =>
        bindingNameIncludes(declaration.name, name),
      )
    ) {
      declarations.push(statement);
    }
  }
  return declarations;
}

function declarationIsTypeOnly(declaration: ts.Node): boolean {
  return ts.isInterfaceDeclaration(declaration) || ts.isTypeAliasDeclaration(declaration);
}

function exportedDeclaration(
  file: string,
  exportedName: string,
  context: ResolutionContext,
): { readonly typeOnly: boolean } | null {
  const ast = sourceFile(file, context);
  const declarations = declarationsForName(ast, exportedName).filter((declaration) => {
    const modifiers = ts.canHaveModifiers(declaration) ? ts.getModifiers(declaration) : undefined;
    return modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
  });
  if (declarations.length > 0) {
    return {
      typeOnly: declarations.every((declaration) => declarationIsTypeOnly(declaration)),
    };
  }
  if (exportedName !== 'default') return null;
  for (const statement of ast.statements) {
    if (ts.isExportAssignment(statement)) {
      if (ts.isIdentifier(statement.expression)) {
        const localDeclarations = declarationsForName(ast, statement.expression.text);
        if (localDeclarations.length > 0) {
          return {
            typeOnly: localDeclarations.every((declaration) => declarationIsTypeOnly(declaration)),
          };
        }
      }
      return { typeOnly: false };
    }
    const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined;
    if (modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)) {
      return {
        typeOnly: declarationIsTypeOnly(statement),
      };
    }
  }
  return null;
}

function importedBinding(
  ast: ts.SourceFile,
  localName: string,
  typeOnly: boolean,
): ImportedBinding | null {
  for (const imported of ast.statements) {
    if (
      ts.isImportEqualsDeclaration(imported) &&
      imported.name.text === localName &&
      ts.isQualifiedName(imported.moduleReference)
    ) {
      let qualifiedName: ts.EntityName = imported.moduleReference;
      const members: string[] = [];
      while (ts.isQualifiedName(qualifiedName)) {
        members.unshift(qualifiedName.right.text);
        qualifiedName = qualifiedName.left;
      }
      if (ts.isIdentifier(qualifiedName)) {
        const namespace = importedBinding(ast, qualifiedName.text, typeOnly || imported.isTypeOnly);
        const [member] = members;
        if (namespace?.importedName === null && members.length === 1 && member !== undefined) {
          return {
            ...namespace,
            importedName: member,
          };
        }
      }
    }
    if (
      ts.isImportEqualsDeclaration(imported) &&
      imported.name.text === localName &&
      ts.isExternalModuleReference(imported.moduleReference) &&
      imported.moduleReference.expression &&
      ts.isStringLiteralLike(imported.moduleReference.expression)
    ) {
      return {
        specifier: imported.moduleReference.expression.text,
        importedName: null,
        declaredLocally: false,
        typeOnly: typeOnly || imported.isTypeOnly,
      };
    }
    if (
      !ts.isImportDeclaration(imported) ||
      !ts.isStringLiteralLike(imported.moduleSpecifier) ||
      !imported.importClause
    ) {
      continue;
    }
    if (imported.importClause.name?.text === localName) {
      return {
        specifier: imported.moduleSpecifier.text,
        importedName: 'default',
        declaredLocally: false,
        typeOnly: typeOnly || imported.importClause.phaseModifier === ts.SyntaxKind.TypeKeyword,
      };
    }
    const bindings = imported.importClause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings) && bindings.name.text === localName) {
      return {
        specifier: imported.moduleSpecifier.text,
        importedName: null,
        declaredLocally: false,
        typeOnly: typeOnly || imported.importClause.phaseModifier === ts.SyntaxKind.TypeKeyword,
      };
    }
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    const binding = bindings.elements.find((candidate) => candidate.name.text === localName);
    if (!binding) continue;
    return {
      specifier: imported.moduleSpecifier.text,
      importedName: binding.propertyName?.text ?? binding.name.text,
      declaredLocally: false,
      typeOnly:
        typeOnly ||
        imported.importClause.phaseModifier === ts.SyntaxKind.TypeKeyword ||
        binding.isTypeOnly,
    };
  }
  return null;
}

function localExportBinding(
  file: string,
  exportedName: string,
  context: ResolutionContext,
): LocalExportBinding | null {
  const ast = sourceFile(file, context);
  if (exportedName === 'default') {
    const assignment = ast.statements.find(
      (statement) => ts.isExportAssignment(statement) && ts.isIdentifier(statement.expression),
    );
    if (assignment && ts.isExportAssignment(assignment) && ts.isIdentifier(assignment.expression)) {
      const binding = importedBinding(ast, assignment.expression.text, false);
      if (binding) return binding;
    }
  }
  const exportedImportEquals = ast.statements.find((statement) => {
    if (!ts.isImportEqualsDeclaration(statement) || statement.name.text !== exportedName) {
      return false;
    }
    const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined;
    return modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
  });
  if (exportedImportEquals) {
    const binding = importedBinding(ast, exportedName, false);
    if (binding) return binding;
  }
  for (const statement of ast.statements) {
    if (
      !ts.isExportDeclaration(statement) ||
      statement.moduleSpecifier ||
      !statement.exportClause ||
      !ts.isNamedExports(statement.exportClause)
    ) {
      continue;
    }
    const element = statement.exportClause.elements.find(
      (candidate) => candidate.name.text === exportedName,
    );
    if (!element) continue;
    const localName = element.propertyName?.text ?? element.name.text;
    const localDeclarations = declarationsForName(ast, localName);
    if (localDeclarations.length > 0) {
      return {
        declaredLocally: true,
        typeOnly:
          statement.isTypeOnly ||
          element.isTypeOnly ||
          localDeclarations.every((declaration) => declarationIsTypeOnly(declaration)),
      };
    }
    return (
      importedBinding(ast, localName, statement.isTypeOnly || element.isTypeOnly) ?? {
        matchedUnresolved: true,
        typeOnly: statement.isTypeOnly || element.isTypeOnly,
      }
    );
  }
  return null;
}

function moduleKind(file: string, context: Pick<ResolutionContext, 'repoRoot'>): ModuleKind {
  const location = repositoryPath(context.repoRoot, file);
  if (location.startsWith('node_modules/')) return 'external';
  if (location.startsWith('..') || location === '') return 'outside';
  return 'repository';
}

function externalPackageForFile(
  file: string,
  context: Pick<ResolutionContext, 'repoRoot'>,
): string | undefined {
  const parts = repositoryPath(context.repoRoot, file).split('/');
  const index = parts.lastIndexOf('node_modules');
  const name = parts[index + 1];
  return name?.startsWith('@') ? `${name}/${parts[index + 2]}` : name;
}

function stateKey(file: string, exportedName: string): string {
  return `${file}\0${exportedName}`;
}

function moduleFacts(file: string, context: ResolutionContext): ModuleFacts {
  const cached = context.moduleFacts.get(file);
  if (cached) return cached;
  const ast = sourceFile(file, context);
  const moduleExports: ModuleExportEntry[] = [];
  const localExportNames: { exportedName: string; typeOnly: boolean }[] = [];
  const starExports: ModuleExportEntry[] = [];
  const directDeclarations: ts.Statement[] = [];
  for (const statement of ast.statements) {
    if (ts.isExportDeclaration(statement)) {
      if (statement.moduleSpecifier && ts.isStringLiteralLike(statement.moduleSpecifier)) {
        const entry: ModuleExportEntry = {
          specifier: statement.moduleSpecifier.text,
          typeOnly: statement.isTypeOnly,
          clause: statement.exportClause,
        };
        moduleExports.push(entry);
        if (!statement.exportClause) starExports.push(entry);
      } else if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
        for (const element of statement.exportClause.elements) {
          localExportNames.push({
            exportedName: element.name.text,
            typeOnly: statement.isTypeOnly || element.isTypeOnly,
          });
        }
      }
      continue;
    }
    const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined;
    if (modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
      if (ts.isImportEqualsDeclaration(statement)) {
        localExportNames.push({
          exportedName: statement.name.text,
          typeOnly: statement.isTypeOnly,
        });
      } else {
        directDeclarations.push(statement);
      }
    }
  }
  const facts = { ast, moduleExports, localExportNames, starExports, directDeclarations };
  context.moduleFacts.set(file, facts);
  return facts;
}

function terminalForResolved({
  resolvedFile,
  specifier,
  symbol,
  typeOnly,
  context,
}: {
  readonly resolvedFile: string;
  readonly specifier: string;
  readonly symbol: string | null;
  readonly typeOnly: boolean;
  readonly context: ResolutionContext;
}): GraphTarget {
  const kind = moduleKind(resolvedFile, context);
  if (kind === 'outside') return { kind: 'unresolved', specifier, typeOnly };
  if (symbol !== null) {
    return {
      kind: 'state',
      file: resolvedFile,
      exportedName: symbol,
      typeOnly,
    };
  }
  if (kind === 'external') {
    return {
      kind: 'external',
      file: resolvedFile,
      packageName: externalPackageForFile(resolvedFile, context),
      identity: `${resolvedFile}\0*`,
      typeOnly,
    };
  }
  return {
    kind: 'repository',
    file: resolvedFile,
    identity: `${resolvedFile}\0*`,
    typeOnly,
  };
}

function resolveGraphTarget({
  file,
  specifier,
  symbol,
  typeOnly,
  context,
}: {
  readonly file: string;
  readonly specifier: string;
  readonly symbol: string | null;
  readonly typeOnly: boolean;
  readonly context: ResolutionContext;
}): GraphTarget {
  const builtin = builtinPackageName(specifier);
  if (builtin) {
    return {
      kind: 'external',
      packageName: builtin,
      identity: `${builtin}\0${symbol ?? '*'}`,
      typeOnly,
    };
  }
  const resolved = resolveModule({
    specifier,
    containingFile: file,
    context,
  });
  if (resolved) {
    return terminalForResolved({
      resolvedFile: resolved.resolvedFileName,
      specifier,
      symbol,
      typeOnly,
      context,
    });
  }
  const packageName = lockedExternalName(specifier, file, context);
  if (packageName) {
    return {
      kind: 'external',
      packageName,
      identity: `${packageName}\0${symbol ?? '*'}`,
      typeOnly,
    };
  }
  return { kind: 'unresolved', specifier, typeOnly };
}

function namedNode(file: string, exportedName: string, context: ResolutionContext): NamedNode {
  const key = stateKey(file, exportedName);
  const cached = context.namedNodes.get(key);
  if (cached) return cached;
  const localBinding = localExportBinding(file, exportedName, context);
  if (localBinding?.declaredLocally) {
    const node: NamedNode = {
      mode: 'terminal',
      targets: [
        {
          kind: moduleKind(file, context),
          file,
          packageName: externalPackageForFile(file, context),
          identity: `${file}\0${exportedName}`,
          typeOnly: localBinding.typeOnly,
        },
      ],
    };
    context.namedNodes.set(key, node);
    return node;
  }
  if (localBinding?.matchedUnresolved) {
    const node: NamedNode = {
      mode: 'explicit',
      targets: [{ kind: 'unresolved-name', exportedName, typeOnly: localBinding.typeOnly }],
    };
    context.namedNodes.set(key, node);
    return node;
  }
  if (localBinding) {
    const node: NamedNode = {
      mode: 'explicit',
      targets: [
        resolveGraphTarget({
          file,
          specifier: localBinding.specifier,
          symbol: localBinding.importedName,
          typeOnly: localBinding.typeOnly,
          context,
        }),
      ],
    };
    context.namedNodes.set(key, node);
    return node;
  }
  const declaration = exportedDeclaration(file, exportedName, context);
  if (declaration) {
    const node: NamedNode = {
      mode: 'terminal',
      targets: [
        {
          kind: moduleKind(file, context),
          file,
          packageName: externalPackageForFile(file, context),
          identity: `${file}\0${exportedName}`,
          typeOnly: declaration.typeOnly,
        },
      ],
    };
    context.namedNodes.set(key, node);
    return node;
  }
  const facts = moduleFacts(file, context);
  const explicitTargets: GraphTarget[] = [];
  for (const entry of facts.moduleExports) {
    if (!entry.clause) continue;
    if (ts.isNamespaceExport(entry.clause)) {
      if (entry.clause.name.text !== exportedName) continue;
      explicitTargets.push(
        resolveGraphTarget({
          file,
          specifier: entry.specifier,
          symbol: null,
          typeOnly: entry.typeOnly,
          context,
        }),
      );
      break;
    }
    const element = entry.clause.elements.find((candidate) => candidate.name.text === exportedName);
    if (!element) continue;
    explicitTargets.push(
      resolveGraphTarget({
        file,
        specifier: entry.specifier,
        symbol: element.propertyName?.text ?? element.name.text,
        typeOnly: entry.typeOnly || element.isTypeOnly,
        context,
      }),
    );
    break;
  }
  if (explicitTargets.length > 0) {
    const node: NamedNode = { mode: 'explicit', targets: explicitTargets };
    context.namedNodes.set(key, node);
    return node;
  }
  const targets =
    exportedName === 'default'
      ? []
      : facts.starExports.map((entry) =>
          resolveGraphTarget({
            file,
            specifier: entry.specifier,
            symbol: exportedName,
            typeOnly: entry.typeOnly,
            context,
          }),
        );
  const node: NamedNode = { mode: 'stars', targets };
  context.namedNodes.set(key, node);
  return node;
}

function mergeOutcome(target: Map<string, TerminalTarget>, outcome: TerminalTarget): void {
  const existing = target.get(outcome.identity);
  if (!existing || (existing.typeOnly && !outcome.typeOnly)) {
    if (!existing && target.size === 2) return;
    target.set(outcome.identity, outcome);
  }
}

function evaluateNamedGraph(
  file: string,
  exportedName: string,
  context: ResolutionContext,
): NamedGraph {
  const rootKey = stateKey(file, exportedName);
  const states = new Map<string, GraphState>();
  const queue: { file: string; exportedName: string }[] = [{ file, exportedName }];
  for (const state of queue) {
    const key = stateKey(state.file, state.exportedName);
    if (states.has(key)) continue;
    const node = namedNode(state.file, state.exportedName, context);
    states.set(key, { ...state, node });
    for (const target of node.targets) {
      if (target.kind === 'state') {
        queue.push({ file: target.file, exportedName: target.exportedName });
      }
    }
  }
  const results = new Map(
    [...states.keys()].map((key): [string, Map<string, TerminalTarget>] => [
      key,
      new Map<string, TerminalTarget>(),
    ]),
  );
  const dependents = new Map([...states.keys()].map((key): [string, string[]] => [key, []]));
  for (const [key, state] of states) {
    for (const target of state.node.targets) {
      if (target.kind !== 'state') continue;
      requiredEntry(dependents, stateKey(target.file, target.exportedName)).push(key);
    }
  }
  const pending = [...states.keys()];
  const queued = new Set(pending);
  for (const key of pending) {
    queued.delete(key);
    const state = requiredEntry(states, key);
    const next = new Map<string, TerminalTarget>();
    for (const target of state.node.targets) {
      if (target.kind === 'repository' || target.kind === 'external' || target.kind === 'outside') {
        if (target.kind !== 'outside') mergeOutcome(next, target);
        continue;
      }
      if (target.kind !== 'state') continue;
      const child = requiredEntry(results, stateKey(target.file, target.exportedName));
      for (const outcome of child.values()) {
        mergeOutcome(next, {
          ...outcome,
          typeOnly: target.typeOnly || outcome.typeOnly,
        });
      }
    }
    const previous = requiredEntry(results, key);
    const changed =
      next.size !== previous.size ||
      [...next].some(
        ([identity, outcome]) => previous.get(identity)?.typeOnly !== outcome.typeOnly,
      );
    if (!changed) continue;
    results.set(key, next);
    for (const dependent of requiredEntry(dependents, key)) {
      if (queued.has(dependent)) continue;
      queued.add(dependent);
      pending.push(dependent);
    }
  }
  return { states, results, rootKey };
}

function repositoryChainStep(file: string, context: Pick<ResolutionContext, 'repoRoot'>): string[] {
  return moduleKind(file, context) === 'repository' ? [repositoryPath(context.repoRoot, file)] : [];
}

function traceNamedOutcome({
  graph,
  context,
  typeOnly,
}: GraphTraceRequest): (TerminalTarget & { readonly chain: readonly string[] }) | null {
  const root = requiredEntry(graph.states, graph.rootKey);
  const rootResults = requiredEntry(graph.results, graph.rootKey);
  if (rootResults.size !== 1) return null;
  const [rootResult] = rootResults;
  if (!rootResult) return null;
  const [wantedIdentity, wantedOutcome] = rootResult;
  const queue: TraceItem[] = [
    {
      file: root.file,
      exportedName: root.exportedName,
      chain: [],
      typeOnly,
      visited: new Set(),
    },
  ];
  for (const current of queue) {
    const key = stateKey(current.file, current.exportedName);
    if (current.visited.has(key)) continue;
    const visited = new Set(current.visited);
    visited.add(key);
    const state = requiredEntry(graph.states, key);
    for (const target of state.node.targets) {
      const nextTypeOnly = current.typeOnly || target.typeOnly;
      if (target.identity === wantedIdentity) {
        return {
          ...wantedOutcome,
          chain:
            state.node.mode === 'terminal'
              ? current.chain
              : [...current.chain, ...repositoryChainStep(current.file, context)],
          typeOnly: nextTypeOnly || wantedOutcome.typeOnly,
        };
      }
      if (target.kind !== 'state') continue;
      const child = requiredEntry(graph.results, stateKey(target.file, target.exportedName));
      const childOutcome = child.get(wantedIdentity);
      if (!childOutcome) continue;
      if (
        (current.typeOnly || target.typeOnly || childOutcome.typeOnly) !==
        (typeOnly || wantedOutcome.typeOnly)
      ) {
        continue;
      }
      queue.push({
        file: target.file,
        exportedName: target.exportedName,
        chain: [...current.chain, ...repositoryChainStep(current.file, context)],
        typeOnly: nextTypeOnly,
        visited,
      });
    }
  }
  return null;
}

function traceNamedFailure({ graph, context, typeOnly }: GraphTraceRequest): Destination {
  const root = requiredEntry(graph.states, graph.rootKey);
  const queue: TraceItem[] = [
    {
      file: root.file,
      exportedName: root.exportedName,
      chain: [],
      typeOnly,
      visited: new Set(),
    },
  ];
  for (const current of queue) {
    const key = stateKey(current.file, current.exportedName);
    if (current.visited.has(key)) {
      return {
        unresolvedName: current.exportedName,
        chain: current.chain,
        typeOnly: current.typeOnly,
      };
    }
    const visited = new Set(current.visited);
    visited.add(key);
    const state = requiredEntry(graph.states, key);
    if (state.node.targets.length === 0) {
      return {
        unresolvedName: current.exportedName,
        chain: current.chain,
        typeOnly: current.typeOnly,
      };
    }
    if (state.node.mode === 'stars') {
      const productive = state.node.targets.filter(
        (target) =>
          target.kind === 'state' &&
          requiredEntry(graph.results, stateKey(target.file, target.exportedName)).size > 0,
      );
      if (productive.length === 0) {
        return {
          unresolvedName: current.exportedName,
          chain: [...current.chain, ...repositoryChainStep(current.file, context)],
          typeOnly: current.typeOnly,
        };
      }
      continue;
    }
    for (const target of state.node.targets) {
      const nextTypeOnly = current.typeOnly || target.typeOnly;
      if (target.kind === 'unresolved') {
        return {
          unresolvedSpecifier: target.specifier,
          chain: [...current.chain, ...repositoryChainStep(current.file, context)],
          typeOnly: nextTypeOnly,
        };
      }
      if (target.kind === 'unresolved-name') {
        return {
          unresolvedName: target.exportedName,
          chain: current.chain,
          typeOnly: nextTypeOnly,
        };
      }
      if (target.kind === 'state') {
        if (
          moduleKind(target.file, context) === 'external' &&
          requiredEntry(graph.results, stateKey(target.file, target.exportedName)).size === 0
        ) {
          return {
            unresolvedName: current.exportedName,
            chain: [...current.chain, ...repositoryChainStep(current.file, context)],
            typeOnly: nextTypeOnly,
          };
        }
        queue.push({
          file: target.file,
          exportedName: target.exportedName,
          chain: [...current.chain, ...repositoryChainStep(current.file, context)],
          typeOnly: nextTypeOnly,
          visited,
        });
      }
    }
  }
  return { unresolvedName: root.exportedName, chain: [], typeOnly };
}

function resolveNamedExport({
  file,
  exportedName,
  context,
  typeOnly,
}: {
  readonly file: string;
  readonly exportedName: string;
  readonly context: ResolutionContext;
  readonly typeOnly: boolean;
}): Destination {
  const graph = evaluateNamedGraph(file, exportedName, context);
  if (requiredEntry(graph.results, graph.rootKey).size > 1) {
    return { unresolvedName: exportedName, chain: [], typeOnly };
  }
  const outcome = traceNamedOutcome({ graph, context, typeOnly });
  if (!outcome) return traceNamedFailure({ graph, context, typeOnly });
  if (outcome.kind === 'external') {
    return {
      externalPackageName: outcome.packageName,
      externalModuleIdentity: outcome.file,
      chain: outcome.chain,
      typeOnly: outcome.typeOnly,
    };
  }
  return {
    file: outcome.file,
    originIdentity: outcome.identity,
    chain: outcome.chain,
    typeOnly: outcome.typeOnly,
  };
}

function resolveExportAll({
  file,
  context,
  chain,
  typeOnly,
}: {
  readonly file: string;
  readonly context: ResolutionContext;
  readonly chain: readonly string[];
  readonly typeOnly: boolean;
}): Destination[] {
  const queue: { file: string; chain: readonly string[]; typeOnly: boolean }[] = [
    { file, chain, typeOnly },
  ];
  const expanded = new Set<string>();
  const destinations: Destination[] = [];
  for (const current of queue) {
    const state = `${current.file}\0${current.typeOnly ? 'type' : 'value'}`;
    if (expanded.has(state)) continue;
    expanded.add(state);
    const facts = moduleFacts(current.file, context);
    if (facts.directDeclarations.length > 0) {
      destinations.push({
        file: current.file,
        chain: current.chain,
        typeOnly:
          current.typeOnly ||
          facts.directDeclarations.every((declaration) => declarationIsTypeOnly(declaration)),
      });
    }
    for (const local of facts.localExportNames) {
      const destination = resolveNamedExport({
        file: current.file,
        exportedName: local.exportedName,
        context,
        typeOnly: current.typeOnly || local.typeOnly,
      });
      destinations.push({
        ...destination,
        chain: [
          ...current.chain,
          ...(destination.unresolvedName && destination.chain.length === 0
            ? repositoryChainStep(current.file, context)
            : destination.chain),
        ],
      });
    }
    for (const entry of facts.moduleExports) {
      const target = resolveGraphTarget({
        file: current.file,
        specifier: entry.specifier,
        symbol: null,
        typeOnly: current.typeOnly || entry.typeOnly,
        context,
      });
      const nextChain = [...current.chain, ...repositoryChainStep(current.file, context)];
      if (target.kind === 'unresolved') {
        destinations.push({
          unresolvedSpecifier: target.specifier,
          chain: nextChain,
          typeOnly: target.typeOnly,
        });
        continue;
      }
      if (target.kind === 'external') {
        destinations.push({
          externalPackageName: target.packageName,
          externalModuleIdentity: target.file,
          chain: nextChain,
          typeOnly: target.typeOnly,
        });
        continue;
      }
      if (target.kind === 'repository' && !entry.clause) {
        queue.push({
          file: target.file,
          chain: nextChain,
          typeOnly: target.typeOnly,
        });
        continue;
      }
      if (target.kind === 'repository' && entry.clause) {
        if (ts.isNamespaceExport(entry.clause)) {
          destinations.push({ file: target.file, chain: nextChain, typeOnly: target.typeOnly });
          continue;
        }
        for (const element of entry.clause.elements) {
          const destination = resolveNamedExport({
            file: target.file,
            exportedName: element.propertyName?.text ?? element.name.text,
            context,
            typeOnly: target.typeOnly || element.isTypeOnly,
          });
          destinations.push({
            ...destination,
            chain: [...nextChain, ...destination.chain],
          });
        }
      }
    }
  }
  if (destinations.length === 0) destinations.push({ file, chain, typeOnly });
  const unique = new Map<string, Destination>();
  for (const destination of destinations) {
    const identity =
      destination.file ??
      destination.externalModuleIdentity ??
      destination.externalPackageName ??
      destination.unresolvedSpecifier ??
      destination.unresolvedName;
    const publicIdentity = destination.externalPackageName ?? identity;
    const key = `${publicIdentity}\0${
      destination.unresolvedName || destination.unresolvedSpecifier
        ? destination.chain.join('\0')
        : ''
    }`;
    const existing = unique.get(key);
    if (!existing || (existing.typeOnly && !destination.typeOnly)) {
      unique.set(key, destination);
    }
  }
  return [...unique.values()];
}

function resolvedEdges({
  specifier,
  names,
  followAll,
  typeOnly,
  containingFile,
  context,
}: {
  readonly specifier: string;
  readonly names: readonly ImportName[];
  readonly followAll: boolean;
  readonly typeOnly: boolean;
  readonly containingFile: string;
  readonly context: ResolutionContext;
}): ImportEdge[] {
  const builtin = builtinPackageName(specifier);
  if (builtin) {
    return [
      {
        kind: 'external',
        specifier,
        packageName: builtin,
        reExportChain: [],
        typeOnly,
      },
    ];
  }
  const resolved = resolveModule({ specifier, containingFile, context });
  if (!resolved) {
    const packageName = lockedExternalName(specifier, containingFile, context);
    if (packageName)
      return [{ kind: 'external', specifier, packageName, reExportChain: [], typeOnly }];
    return [{ kind: 'unresolved', specifier, typeOnly }];
  }
  const initialPath = repositoryPath(context.repoRoot, resolved.resolvedFileName);
  if (initialPath.startsWith('..') || initialPath === '') {
    return [{ kind: 'unresolved', specifier, typeOnly }];
  }
  if (initialPath.startsWith('node_modules/')) {
    return [
      {
        kind: 'external',
        specifier,
        packageName: externalPackageForFile(resolved.resolvedFileName, context),
        reExportChain: [],
        typeOnly,
      },
    ];
  }
  const jsonDefault =
    initialPath.endsWith('.json') && names.length === 1 && names[0]?.name === 'default';
  if (!names.length || jsonDefault) {
    if (followAll) {
      return resolveExportAll({
        file: resolved.resolvedFileName,
        context,
        chain: [],
        typeOnly,
      }).map(
        (destination): ImportEdge => ({
          ...(destination.unresolvedSpecifier || destination.unresolvedName
            ? {
                kind: 'unresolved',
                specifier: destination.unresolvedSpecifier ?? specifier,
                ...(destination.unresolvedName ? { importedName: destination.unresolvedName } : {}),
                reExportChain: destination.chain,
                typeOnly: destination.typeOnly,
              }
            : destination.externalPackageName
              ? {
                  kind: 'external',
                  specifier,
                  packageName: destination.externalPackageName,
                  reExportChain: destination.chain,
                  typeOnly: destination.typeOnly,
                }
              : {
                  kind: 'repository',
                  specifier,
                  resolvedFile: repositoryPath(context.repoRoot, resolvedFile(destination.file)),
                  reExportChain: destination.chain,
                  typeOnly: destination.typeOnly,
                }),
        }),
      );
    }
    return [
      {
        kind: 'repository',
        specifier,
        resolvedFile: initialPath,
        reExportChain: [],
        typeOnly,
      },
    ];
  }
  const destinations = names.flatMap((name) =>
    name.name === null
      ? resolveExportAll({
          file: resolved.resolvedFileName,
          context,
          chain: [],
          typeOnly: typeOnly || name.typeOnly,
        })
      : [
          resolveNamedExport({
            file: resolved.resolvedFileName,
            exportedName: name.name,
            context,
            typeOnly: typeOnly || name.typeOnly,
          }),
        ],
  );
  const unique = new Map<string, Destination>();
  for (const destination of destinations) {
    const unresolved = destination.unresolvedSpecifier ?? destination.unresolvedName;
    const identity = destination.externalPackageName ?? destination.file ?? unresolved;
    const key = [
      identity,
      unresolved ? destination.chain.join('\0') : '',
      destination.typeOnly ? 'type' : 'value',
    ].join('\0');
    if (!unique.has(key)) unique.set(key, destination);
  }
  return [...unique.values()].map(
    (destination): ImportEdge =>
      destination.unresolvedSpecifier || destination.unresolvedName
        ? {
            kind: 'unresolved',
            specifier: destination.unresolvedSpecifier ?? specifier,
            ...(destination.unresolvedName ? { importedName: destination.unresolvedName } : {}),
            reExportChain: destination.chain,
            typeOnly: destination.typeOnly,
          }
        : destination.externalPackageName
          ? {
              kind: 'external',
              specifier,
              packageName: destination.externalPackageName,
              reExportChain: destination.chain,
              typeOnly: destination.typeOnly,
            }
          : {
              kind: 'repository',
              specifier,
              resolvedFile: repositoryPath(context.repoRoot, resolvedFile(destination.file)),
              reExportChain: destination.chain,
              typeOnly: destination.typeOnly,
            },
  );
}

function entityNameSegments(entityName: ts.EntityName): string[] {
  const segments: string[] = [];
  let current: ts.EntityName = entityName;
  while (ts.isQualifiedName(current)) {
    segments.unshift(current.right.text);
    current = current.left;
  }
  segments.unshift(current.text);
  return segments;
}

export function unaliasSymbol(symbol: ts.Symbol, checker: ts.TypeChecker): ts.Symbol {
  const seen = new Set<ts.Symbol>();
  let current = symbol;
  while (current.flags & ts.SymbolFlags.Alias) {
    if (seen.has(current)) return current;
    seen.add(current);
    current = checker.getAliasedSymbol(current);
  }
  return current;
}

function declarationQualifiedName(declaration: ts.SignatureDeclaration): string | null {
  const name = declaration.name && ts.isIdentifier(declaration.name) ? declaration.name.text : null;
  if (!name) return null;
  if (ts.isClassLike(declaration.parent)) {
    return declaration.parent.name ? `${declaration.parent.name.text}.${name}` : null;
  }
  return name;
}

function constAssertion(expression: ts.Node): expression is ts.AsExpression {
  return (
    ts.isAsExpression(expression) &&
    ts.isTypeReferenceNode(expression.type) &&
    ts.isIdentifier(expression.type.typeName) &&
    expression.type.typeName.text === 'const'
  );
}

function importedValueOrigin(
  symbol: ts.Symbol | undefined,
  checker: ts.TypeChecker,
): { readonly fileName: string; readonly exportName: string } | null {
  const declaration = symbol?.declarations?.[0];
  if (!declaration) return null;
  let importDeclaration: ts.ImportDeclaration | ts.JSDocImportTag;
  let exportName: string;
  if (ts.isImportSpecifier(declaration) && !declaration.isTypeOnly) {
    importDeclaration = declaration.parent.parent.parent;
    exportName = (declaration.propertyName ?? declaration.name).text;
  } else if (ts.isImportClause(declaration) && declaration.name) {
    importDeclaration = declaration.parent;
    exportName = 'default';
  } else {
    return null;
  }
  if (importDeclaration.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword) return null;
  const moduleDeclaration = checker.getSymbolAtLocation(importDeclaration.moduleSpecifier)
    ?.declarations?.[0];
  if (!moduleDeclaration) return null;
  return { fileName: moduleDeclaration.getSourceFile().fileName, exportName };
}

function importedValue(
  symbol: ts.Symbol | undefined,
  checker: ts.TypeChecker,
  locate: (fileName: string) => string,
): StaticValue {
  const origin = importedValueOrigin(symbol, checker);
  if (!origin) return { kind: 'unknown' };
  return { kind: 'import', file: locate(origin.fileName), exportName: origin.exportName };
}

function staticValue(
  expression: ts.Expression,
  checker: ts.TypeChecker,
  locate: (fileName: string) => string,
): StaticValue {
  let current: ts.Expression = expression;
  while (ts.isParenthesizedExpression(current) || constAssertion(current)) {
    current = current.expression;
  }
  if (ts.isStringLiteral(current)) return { kind: 'string', value: current.text };
  if (ts.isIdentifier(current)) {
    return importedValue(checker.getSymbolAtLocation(current), checker, locate);
  }
  if (ts.isArrayLiteralExpression(current)) {
    return {
      kind: 'array',
      elements: current.elements.map((element) => staticValue(element, checker, locate)),
    };
  }
  if (!ts.isObjectLiteralExpression(current)) return { kind: 'unknown' };
  const properties = new Map<string, StaticValue>();
  for (const property of current.properties) {
    if (
      ts.isPropertyAssignment(property) &&
      (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
    ) {
      properties.set(property.name.text, staticValue(property.initializer, checker, locate));
    } else if (ts.isShorthandPropertyAssignment(property)) {
      properties.set(
        property.name.text,
        importedValue(checker.getShorthandAssignmentValueSymbol(property), checker, locate),
      );
    } else {
      return { kind: 'unknown' };
    }
  }
  return { kind: 'object', properties };
}

function exportedSymbol(
  symbol: ts.Symbol,
  name: string,
  checker: ts.TypeChecker,
): ts.Symbol | null {
  const resolved = unaliasSymbol(symbol, checker);
  return checker.getExportsOfModule(resolved).find((candidate) => candidate.name === name) ?? null;
}

function qualifiedSymbol({
  file,
  segments,
  context,
}: {
  readonly file: string;
  readonly segments: readonly string[];
  readonly context: ResolutionContext;
}):
  | { readonly unresolvedName: string | undefined; readonly symbol?: undefined }
  | { readonly symbol: ts.Symbol; readonly declarationFiles: readonly string[] } {
  const semantic = context.semanticForFile(file);
  const source = semantic.program.getSourceFile(file);
  if (!source) return { unresolvedName: segments[0] };
  let symbol = semantic.checker.getSymbolAtLocation(source);
  if (!symbol) return { unresolvedName: segments[0] };
  for (const segment of segments) {
    const member = exportedSymbol(symbol, segment, semantic.checker);
    if (!member) return { unresolvedName: segment };
    symbol = member;
  }
  const resolved = unaliasSymbol(symbol, semantic.checker);
  const declarationFiles = (resolved.declarations ?? [])
    .map((declaration) => context.host.realpath(declaration.getSourceFile().fileName))
    .filter((declarationFile, index, files) => files.indexOf(declarationFile) === index);
  return { symbol: resolved, declarationFiles };
}

function semanticQualifiedDestination({
  file,
  segments,
  context,
}: {
  readonly file: string;
  readonly segments: readonly string[];
  readonly context: ResolutionContext;
}): SemanticDestination {
  const result = qualifiedSymbol({ file, segments, context });
  if (!result.symbol) return result;
  const publicDeclarationFiles = result.declarationFiles.filter(
    (candidate) => moduleKind(candidate, context) !== 'outside',
  );
  const [declarationFile] = publicDeclarationFiles;
  if (publicDeclarationFiles.length !== 1 || declarationFile === undefined) {
    return { unresolvedName: segments.at(-1) };
  }
  const kind = moduleKind(declarationFile, context);
  if (kind === 'external') {
    return {
      kind,
      file: declarationFile,
      packageName: externalPackageForFile(declarationFile, context),
    };
  }
  if (kind === 'repository') return { kind, file: declarationFile };
  return { unresolvedName: segments.at(-1) };
}

function semanticTransitionChain(
  chain: readonly string[],
  file: string,
  destinationFile: string | undefined,
  context: ResolutionContext,
): readonly string[] {
  const step = repositoryChainStep(file, context);
  const [stepPath] = step;
  if (destinationFile === file || stepPath === undefined || chain.includes(stepPath)) return chain;
  return [...chain, ...step];
}

function resolvedQualifiedImportType({
  specifier,
  segments,
  containingFile,
  context,
}: {
  readonly specifier: string;
  readonly segments: readonly string[];
  readonly containingFile: string;
  readonly context: ResolutionContext;
}): ImportEdge[] {
  const builtin = builtinPackageName(specifier);
  if (builtin) {
    return [
      {
        kind: 'external',
        specifier,
        packageName: builtin,
        reExportChain: [],
        typeOnly: true,
      },
    ];
  }
  const resolved = resolveModule({ specifier, containingFile, context });
  if (!resolved) {
    const packageName = lockedExternalName(specifier, containingFile, context);
    return packageName
      ? [{ kind: 'external', specifier, packageName, reExportChain: [], typeOnly: true }]
      : [{ kind: 'unresolved', specifier, typeOnly: true }];
  }
  const initialPath = repositoryPath(context.repoRoot, resolved.resolvedFileName);
  if (initialPath.startsWith('..') || initialPath === '') {
    return [{ kind: 'unresolved', specifier, typeOnly: true }];
  }
  if (initialPath.startsWith('node_modules/')) {
    const semantic = semanticQualifiedDestination({
      file: resolved.resolvedFileName,
      segments,
      context,
    });
    if (semantic.unresolvedName) {
      return [
        {
          kind: 'unresolved',
          specifier,
          importedName: semantic.unresolvedName,
          reExportChain: [],
          typeOnly: true,
        },
      ];
    }
    return [
      {
        kind: 'external',
        specifier,
        packageName:
          semantic.kind === 'external'
            ? semantic.packageName
            : externalPackageForFile(resolved.resolvedFileName, context),
        reExportChain: [],
        typeOnly: true,
      },
    ];
  }
  let file = resolved.resolvedFileName;
  const chain: string[] = [];
  for (const [index, segment] of segments.entries()) {
    const destination = resolveNamedExport({
      file,
      exportedName: segment,
      context,
      typeOnly: true,
    });
    if (destination.unresolvedSpecifier || destination.unresolvedName) {
      return [
        {
          kind: 'unresolved',
          specifier: destination.unresolvedSpecifier ?? specifier,
          ...(destination.unresolvedName ? { importedName: destination.unresolvedName } : {}),
          reExportChain: [...chain, ...destination.chain],
          typeOnly: true,
        },
      ];
    }
    if (destination.externalPackageName) {
      const semantic = semanticQualifiedDestination({
        file,
        segments: segments.slice(index),
        context,
      });
      if (semantic.unresolvedName) {
        return [
          {
            kind: 'unresolved',
            specifier,
            importedName: semantic.unresolvedName,
            reExportChain: [...chain, ...destination.chain],
            typeOnly: true,
          },
        ];
      }
      return [
        {
          kind: 'external',
          specifier,
          packageName:
            semantic.kind === 'external' ? semantic.packageName : destination.externalPackageName,
          reExportChain: semanticTransitionChain(
            [...chain, ...destination.chain],
            file,
            semantic.file,
            context,
          ),
          typeOnly: true,
        },
      ];
    }
    if (destination.file === file && destination.chain.length === 0) {
      const semantic = semanticQualifiedDestination({
        file,
        segments: segments.slice(index),
        context,
      });
      if (semantic.unresolvedName) {
        return [
          {
            kind: 'unresolved',
            specifier,
            importedName: semantic.unresolvedName,
            reExportChain: chain,
            typeOnly: true,
          },
        ];
      }
      if (semantic.kind === 'external') {
        return [
          {
            kind: 'external',
            specifier,
            packageName: semantic.packageName,
            reExportChain: semanticTransitionChain(chain, file, semantic.file, context),
            typeOnly: true,
          },
        ];
      }
      return [
        {
          kind: 'repository',
          specifier,
          resolvedFile: repositoryPath(context.repoRoot, resolvedFile(semantic.file)),
          reExportChain: semanticTransitionChain(chain, file, semantic.file, context),
          typeOnly: true,
        },
      ];
    }
    file = resolvedFile(destination.file);
    chain.push(...destination.chain);
  }
  return [
    {
      kind: 'repository',
      specifier,
      resolvedFile: repositoryPath(context.repoRoot, file),
      reExportChain: chain,
      typeOnly: true,
    },
  ];
}

function isImportMeta(node: ts.Node): node is ts.MetaProperty {
  return (
    ts.isMetaProperty(node) &&
    node.keywordToken === ts.SyntaxKind.ImportKeyword &&
    node.name.text === 'meta'
  );
}

const loaderNames = new Set(['require', 'createRequire', '_load']);

function namesLoaderMember(node: ts.Node): boolean {
  if (ts.isPropertyAccessExpression(node)) return loaderNames.has(node.name.text);
  return (
    ts.isElementAccessExpression(node) &&
    ts.isStringLiteralLike(node.argumentExpression) &&
    loaderNames.has(node.argumentExpression.text)
  );
}

function bindsLoaderName(
  node: ts.Node,
): node is (ts.BindingElement | ts.ImportSpecifier) & { readonly name: ts.Identifier } {
  if (!(ts.isBindingElement(node) || ts.isImportSpecifier(node)) || !ts.isIdentifier(node.name)) {
    return false;
  }
  const boundName = node.propertyName ?? node.name;
  return 'text' in boundName && loaderNames.has(boundName.text);
}

function isIdentifierReference(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isShorthandPropertyAssignment(parent)) return true;
  if (ts.isExportSpecifier(parent)) return (parent.propertyName ?? parent.name) === node;
  if (ts.isQualifiedName(parent) || ts.isTypeQueryNode(parent)) return false;
  return (
    !('name' in parent && parent.name === node) &&
    !('propertyName' in parent && parent.propertyName === node)
  );
}

function isLoaderAlias(
  declaration: ts.VariableDeclaration,
): declaration is ts.VariableDeclaration & { readonly name: ts.Identifier } {
  return (
    ts.isIdentifier(declaration.name) &&
    (declaration.parent.flags & ts.NodeFlags.Const) !== 0 &&
    (ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Export) === 0
  );
}

function isImportMetaProperty(node: ts.Node, name: string): node is ts.PropertyAccessExpression {
  return (
    ts.isPropertyAccessExpression(node) && node.name.text === name && isImportMeta(node.expression)
  );
}

function followsExpression(node: ts.Node): boolean {
  const parent = node.parent;
  return (
    ts.isTemplateMiddle(node) ||
    ts.isTemplateTail(node) ||
    (ts.isBinaryExpression(parent) &&
      parent.operatorToken.kind === ts.SyntaxKind.PlusToken &&
      parent.right === node) ||
    ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) &&
      (parent.arguments?.findIndex((argument) => argument === node) ?? 0) > 0) ||
    (ts.isArrayLiteralExpression(parent) &&
      parent.elements.findIndex((element) => element === node) > 0)
  );
}

function pathLiteralSpecifier(node: ts.Node): string | undefined {
  if (
    !ts.isStringLiteralLike(node) &&
    !ts.isTemplateHead(node) &&
    !ts.isTemplateMiddle(node) &&
    !ts.isTemplateTail(node)
  ) {
    return undefined;
  }
  if (node.text.startsWith('/') && followsExpression(node)) return `.${node.text}`;
  return /^(?:\.{1,2}(?:\/|$)|\/|file:)/i.test(node.text) ? node.text : undefined;
}

export function createTypeScriptImportResolver(
  options: TypeScriptImportResolverOptions,
): TypeScriptImportResolver {
  const { repoRoot, dependencyRoot, previousSnapshot, lockedExternalPackage } = options;
  const memo = lockedExternalPackage ? undefined : options.memo;
  const canonicalRoot = realpathSync(resolve(repoRoot));
  const canonicalDependencyRoot =
    dependencyRoot && resolve(dependencyRoot) !== canonicalRoot ? resolve(dependencyRoot) : null;
  const virtualRoots = workspaceVirtualRoots(canonicalRoot);
  const identity = resolutionIdentity(canonicalRoot, virtualRoots, canonicalDependencyRoot);
  const previousObservations = previousSnapshot?.observations;
  const observations = observedFileSystem(
    canonicalRoot,
    moduleResolutionHost(canonicalRoot, virtualRoots),
    previousSnapshot && previousObservations?.identity === identity
      ? {
          signatures: previousObservations.signatures,
          changedPaths: previousSnapshot.changedPaths,
        }
      : null,
  );
  const host = observations.host;
  const tsconfigHost = configurationHost(host, canonicalRoot, canonicalDependencyRoot);
  let workspaceMembership: {
    readonly snapshot: ReadonlySet<string>;
    readonly dependencyRoot: ReadonlySet<string>;
  } | null = null;
  const leftWorkspace = (configFile: string): boolean => {
    if (canonicalDependencyRoot === null) return false;
    const packagePath = owningPackagePath(canonicalRoot, configFile, observations.exists);
    if (packagePath === null) return false;
    workspaceMembership ??= {
      snapshot: workspacePackagePaths(canonicalRoot),
      dependencyRoot: workspacePackagePaths(canonicalDependencyRoot),
    };
    return (
      workspaceMembership.snapshot.has(packagePath) &&
      !workspaceMembership.dependencyRoot.has(packagePath)
    );
  };
  let memoizedResolutions: Map<string, MemoizedVariant[]> | null | undefined = null;
  const snapshotResolutions: Map<string, ImportEdge[]> | null = memo ? new Map() : null;
  if (memo) {
    memoizedResolutions = memo.snapshots.get(identity);
    if (!memoizedResolutions) {
      memoizedResolutions = new Map();
      memo.snapshots.set(identity, memoizedResolutions);
    }
  }
  const configurationByConfig = new Map<
    string,
    { readonly configuration: ts.ParsedCommandLine; readonly records: ObservationRecords }
  >();
  const semanticByConfiguration = new Map<string, SemanticConfiguration>();
  const sourceFiles = new Map<string, ts.SourceFile>();
  const moduleFacts = new Map<string, ModuleFacts>();
  const defaultOptions: ts.CompilerOptions = {
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    resolveJsonModule: true,
    target: ts.ScriptTarget.ESNext,
  };
  const configurationFor = (configFile: string): ts.ParsedCommandLine => {
    let cached = configurationByConfig.get(configFile);
    if (cached) {
      observations.replay(cached.records);
    } else {
      const parsed = observations.record(() =>
        parseTsconfig(configFile, tsconfigHost, () => leftWorkspace(configFile)),
      );
      cached = { configuration: parsed.value, records: parsed.records };
      configurationByConfig.set(configFile, cached);
    }
    return cached.configuration;
  };
  const tsconfigFor = (file: string): string | null =>
    findTsconfig(canonicalRoot, file, observations.exists);
  let retainedConfiguration: string | null = null;
  const optionsForFile = (file: string): ts.CompilerOptions => {
    const configFile = tsconfigFor(file);
    if (!configFile) return defaultOptions;
    return configurationFor(configFile).options;
  };
  const semanticForFile = (file: string): SemanticProgram => {
    const configFile = tsconfigFor(file);
    const key = configFile ?? `\0${file}`;
    const configuration = configFile ? configurationFor(configFile) : null;
    let cached = semanticByConfiguration.get(key);
    if (!cached) {
      let configuredRootNames: readonly string[];
      let options: ts.CompilerOptions;
      if (configuration) {
        configuredRootNames = configuration.fileNames;
        options = configuration.options;
      } else {
        configuredRootNames = [];
        options = defaultOptions;
      }
      const compilerHost = ts.createCompilerHost(options, true);
      compilerHost.fileExists = host.fileExists;
      compilerHost.readFile = host.readFile;
      compilerHost.directoryExists = host.directoryExists;
      compilerHost.getDirectories = host.getDirectories;
      compilerHost.realpath = host.realpath;
      compilerHost.getCurrentDirectory = host.getCurrentDirectory;
      cached = {
        configured: null,
        configuredRootNames,
        configuredRootSet: new Set(configuredRootNames.map((rootName) => resolve(rootName))),
        compilerHost,
        options,
        previousProgram: undefined,
        programRecords: new Map(),
        pristine: false,
        isolated: new Map(),
      };
      semanticByConfiguration.set(key, cached);
    }
    const absoluteFile = resolve(file);
    if (cached.configuredRootSet.has(absoluteFile)) {
      if (cached.configured) {
        observations.replay(cached.programRecords);
      } else {
        const built = observations.record(() =>
          ts.createProgram({
            rootNames: cached.configuredRootNames,
            options: cached.options,
            host: cached.compilerHost,
          }),
        );
        cached.configured = {
          program: built.value,
          checker: built.value.getTypeChecker(),
        };
        cached.previousProgram = built.value;
        cached.programRecords = built.records;
        cached.pristine = true;
      }
      if (
        cached.configured.program.getSourceFile(file) ||
        cached.configured.program.getSourceFile(absoluteFile)
      ) {
        if (cached.pristine) retainedConfiguration = key;
        return cached.configured;
      }
      const rootNames = [...new Set([...cached.configuredRootNames, file])];
      const extended = observations.record(() =>
        ts.createProgram({
          rootNames,
          options: cached.options,
          host: cached.compilerHost,
          ...(cached.previousProgram === undefined ? {} : { oldProgram: cached.previousProgram }),
        }),
      );
      for (const [observation, signature] of extended.records) {
        cached.programRecords.set(observation, signature);
      }
      cached.previousProgram = extended.value;
      cached.configured = { program: extended.value, checker: extended.value.getTypeChecker() };
      cached.pristine = false;
      return cached.configured;
    }
    const isolated = cached.isolated.get(absoluteFile);
    if (isolated) return isolated;
    const program = ts.createProgram({
      rootNames: [absoluteFile],
      options: cached.options,
      host: cached.compilerHost,
    });
    const result = { program, checker: program.getTypeChecker() };
    cached.isolated.set(absoluteFile, result);
    return result;
  };
  const implementedFunctionDeclaration = (declaration: ts.Declaration): boolean => {
    if (declaration.getSourceFile().isDeclarationFile) return false;
    if (ts.isFunctionDeclaration(declaration)) return Boolean(declaration.body);
    if (!ts.isVariableDeclaration(declaration) || !declaration.initializer) return false;
    if ((declaration.parent.flags & ts.NodeFlags.Const) === 0) return false;
    let expression = declaration.initializer;
    while (ts.isParenthesizedExpression(expression) || ts.isSatisfiesExpression(expression)) {
      expression = expression.expression;
    }
    return ts.isArrowFunction(expression) || ts.isFunctionExpression(expression);
  };
  const listImplementedFunctionExportNames = (file: string): Set<string> => {
    const absoluteFile = resolve(canonicalRoot, file);
    const semantic = semanticForFile(absoluteFile);
    const source = semantic.program.getSourceFile(absoluteFile);
    if (!source) return new Set();
    const symbol = semantic.checker.getSymbolAtLocation(source);
    if (!symbol) return new Set();
    const context: ResolutionContext = {
      optionsForFile,
      host,
      repoRoot: canonicalRoot,
      sourceFiles,
      moduleFacts,
      namedNodes: new Map(),
      semanticForFile,
    };
    return new Set(
      semantic.checker
        .getExportsOfModule(symbol)
        .filter((entry) => {
          const named = resolveNamedExport({
            file: absoluteFile,
            exportedName: entry.name,
            context,
            typeOnly: false,
          });
          if (named.typeOnly) return false;
          if ((entry.flags & ts.SymbolFlags.Alias) !== 0) {
            const declarations = entry.getDeclarations() ?? [];
            if (
              declarations.some(
                (declaration) =>
                  (ts.isExportSpecifier(declaration) &&
                    (declaration.isTypeOnly ||
                      (ts.isExportDeclaration(declaration.parent.parent) &&
                        declaration.parent.parent.isTypeOnly))) ||
                  (ts.isImportSpecifier(declaration) && declaration.isTypeOnly),
              )
            ) {
              return false;
            }
          }
          const target =
            (entry.flags & ts.SymbolFlags.Alias) !== 0
              ? semantic.checker.getAliasedSymbol(entry)
              : entry;
          return (target.getDeclarations() ?? []).some(implementedFunctionDeclaration);
        })
        .map((entry) => entry.name),
    );
  };
  const listStaticCalls = ({
    files,
    callee,
  }: {
    readonly files: readonly string[];
    readonly callee: StaticCallee;
  }): StaticCall[] => {
    const locate = (fileName: string): string =>
      repositoryPath(canonicalRoot, host.realpath(fileName));
    const calls: StaticCall[] = [];
    const filesByConfiguration = Map.groupBy(
      files,
      (file) => tsconfigFor(resolve(canonicalRoot, file)) ?? '',
    );
    for (const group of filesByConfiguration.values()) {
      for (const file of group) {
        releaseIsolatedPrograms();
        const absoluteFile = resolve(canonicalRoot, file);
        const { program, checker } = semanticForFile(absoluteFile);
        const source = program.getSourceFile(absoluteFile);
        if (!source) continue;
        const callsCallee = (call: ts.CallExpression): boolean =>
          checker
            .getTypeAtLocation(call.expression)
            .getCallSignatures()
            .some((signature) => {
              const declaration = signature.getDeclaration();
              return (
                declaration &&
                declarationQualifiedName(declaration) === callee.name &&
                locate(declaration.getSourceFile().fileName) === callee.file
              );
            });
        const visit = (node: ts.Node): void => {
          if (ts.isCallExpression(node) && callsCallee(node)) {
            calls.push({
              file,
              line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
              arguments: node.arguments.map((argument) => staticValue(argument, checker, locate)),
            });
          }
          ts.forEachChild(node, visit);
        };
        visit(source);
      }
      releaseSemanticPrograms();
    }
    return calls;
  };
  const resolveFile = (file: string): ImportEdge[] => {
    const namedNodes = new Map<string, NamedNode>();
    const absoluteFile = resolve(canonicalRoot, file);
    const context: ResolutionContext = {
      optionsForFile,
      host,
      repoRoot: canonicalRoot,
      sourceFiles,
      moduleFacts,
      namedNodes,
      semanticForFile,
      lockedExternalPackage,
    };
    const syntaxAst = sourceFile(absoluteFile, { ...context, sourceFiles });
    const isNodeModuleSpecifier = (specifier: string): boolean =>
      specifier === 'node:module' || specifier === 'module';
    const usesNodeCreateRequire = syntaxAst.statements.some((statement) => {
      if (ts.isImportDeclaration(statement) && ts.isStringLiteralLike(statement.moduleSpecifier)) {
        return isNodeModuleSpecifier(statement.moduleSpecifier.text);
      }
      return (
        ts.isImportEqualsDeclaration(statement) &&
        ts.isExternalModuleReference(statement.moduleReference) &&
        statement.moduleReference.expression &&
        ts.isStringLiteralLike(statement.moduleReference.expression) &&
        isNodeModuleSpecifier(statement.moduleReference.expression.text)
      );
    });
    let mentionsLoader = false;
    function findLoaderIdentifier(node: ts.Node): void {
      if (ts.isIdentifier(node) && loaderNames.has(node.text)) mentionsLoader = true;
      if (!mentionsLoader) ts.forEachChild(node, findLoaderIdentifier);
    }
    findLoaderIdentifier(syntaxAst);
    const semantic = usesNodeCreateRequire || mentionsLoader ? semanticForFile(absoluteFile) : null;
    const ast = semantic?.program.getSourceFile(absoluteFile) ?? syntaxAst;
    const checker = semantic?.checker ?? null;
    const edges: ImportEdge[] = [];
    const createRequireSymbols = new Set<ts.Symbol>();
    const nodeModuleNamespaceSymbols = new Set<ts.Symbol>();
    const symbolAt = (node: ts.Node): ts.Symbol | undefined => checker?.getSymbolAtLocation(node);
    const hasSymbol = (symbols: ReadonlySet<ts.Symbol>, node: ts.Node): boolean => {
      const symbol = symbolAt(node);
      return symbol !== undefined && symbols.has(symbol);
    };
    const recordCreateRequireSymbol = (node: ts.Node): void => {
      const symbol = checker?.getSymbolAtLocation(node);
      if (symbol) createRequireSymbols.add(symbol);
    };
    const recordNodeModuleNamespace = (node: ts.Node): void => {
      const symbol = checker?.getSymbolAtLocation(node);
      if (symbol) nodeModuleNamespaceSymbols.add(symbol);
    };
    const recordCreateRequireBindings = (name: ts.BindingName): void => {
      if (!ts.isObjectBindingPattern(name)) return;
      for (const element of name.elements) {
        if (!ts.isIdentifier(element.name)) continue;
        const propertyName = element.propertyName;
        const exportedName =
          propertyName && ts.isIdentifier(propertyName) ? propertyName.text : element.name.text;
        if (exportedName === 'createRequire') recordCreateRequireSymbol(element.name);
      }
    };
    for (const statement of ast.statements) {
      if (
        ts.isImportEqualsDeclaration(statement) &&
        ts.isExternalModuleReference(statement.moduleReference) &&
        statement.moduleReference.expression &&
        ts.isStringLiteralLike(statement.moduleReference.expression) &&
        isNodeModuleSpecifier(statement.moduleReference.expression.text)
      ) {
        recordNodeModuleNamespace(statement.name);
        continue;
      }
      if (
        !ts.isImportDeclaration(statement) ||
        !ts.isStringLiteralLike(statement.moduleSpecifier) ||
        !isNodeModuleSpecifier(statement.moduleSpecifier.text) ||
        !statement.importClause
      ) {
        continue;
      }
      if (statement.importClause.name) {
        recordNodeModuleNamespace(statement.importClause.name);
      }
      const bindings = statement.importClause.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          if ((element.propertyName?.text ?? element.name.text) === 'createRequire') {
            recordCreateRequireSymbol(element.name);
          }
        }
      }
      if (bindings && ts.isNamespaceImport(bindings)) {
        recordNodeModuleNamespace(bindings.name);
      }
    }
    const isSourceFileBase = (argument: ts.Expression | undefined): boolean =>
      !!argument && isImportMetaProperty(argument, 'url');
    const commonJsLoaderSymbols = new Map<ts.Symbol, Loader>();
    const unboundLoaderAliases = new Map<string, Loader>();
    const ambientRequire = (identifier: ts.Node): Loader | null => {
      if (!ts.isIdentifier(identifier) || identifier.text !== 'require') return null;
      const symbol = checker?.getSymbolAtLocation(identifier);
      const declarations = symbol?.getDeclarations() ?? [];
      if (
        !symbol ||
        declarations.every((declaration) => declaration.getSourceFile().isDeclarationFile)
      ) {
        return { kind: 'source-file' };
      }
      return null;
    };
    const seedAmbientRequire = (node: ts.Node): void => {
      if (checker) {
        if (ts.isIdentifier(node) && node.text === 'require') {
          const symbol = checker.getSymbolAtLocation(node);
          if (symbol && ambientRequire(node)) {
            commonJsLoaderSymbols.set(symbol, { kind: 'source-file' });
          }
        }
        ts.forEachChild(node, seedAmbientRequire);
      }
    };
    seedAmbientRequire(ast);
    const isNodeModuleRequireCall = (expression: ts.Node): boolean => {
      if (!ts.isCallExpression(expression) || expression.arguments.length < 1) return false;
      const argument = expression.arguments[0];
      if (
        argument === undefined ||
        !ts.isStringLiteralLike(argument) ||
        !isNodeModuleSpecifier(argument.text)
      ) {
        return false;
      }
      const callee = expression.expression;
      if (!ts.isIdentifier(callee)) return false;
      const calleeSymbol = symbolAt(callee);
      return Boolean(
        ambientRequire(callee) ||
        (calleeSymbol !== undefined && commonJsLoaderSymbols.get(calleeSymbol)),
      );
    };
    const isNodeModuleDynamicImport = (expression: ts.Expression): boolean => {
      if (!ts.isAwaitExpression(expression) || !ts.isCallExpression(expression.expression)) {
        return false;
      }
      const argument = expression.expression.arguments[0];
      return (
        expression.expression.expression.kind === ts.SyntaxKind.ImportKeyword &&
        argument !== undefined &&
        ts.isStringLiteralLike(argument) &&
        isNodeModuleSpecifier(argument.text)
      );
    };
    const isNodeModuleNamespace = (expression: ts.Node): boolean =>
      (ts.isIdentifier(expression) && hasSymbol(nodeModuleNamespaceSymbols, expression)) ||
      isNodeModuleRequireCall(expression);
    const isNodeCreateRequire = (expression: ts.Node): boolean =>
      (ts.isIdentifier(expression) && hasSymbol(createRequireSymbols, expression)) ||
      (ts.isPropertyAccessExpression(expression) &&
        expression.name.text === 'createRequire' &&
        isNodeModuleNamespace(expression.expression));
    const loaderForExpression = (expression: ts.Node): Loader | null => {
      if (isImportMetaProperty(expression, 'resolve')) return { kind: 'source-file' };
      if (ts.isIdentifier(expression)) {
        const symbol = checker?.getSymbolAtLocation(expression);
        return (
          (symbol
            ? commonJsLoaderSymbols.get(symbol)
            : unboundLoaderAliases.get(expression.text)) ?? ambientRequire(expression)
        );
      }
      if (ts.isPropertyAccessExpression(expression) && expression.name.text === 'resolve') {
        return loaderForExpression(expression.expression);
      }
      if (ts.isCallExpression(expression) && isNodeCreateRequire(expression.expression)) {
        return isSourceFileBase(expression.arguments[0])
          ? { kind: 'source-file' }
          : { kind: 'unprovable-base' };
      }
      return null;
    };
    function discoverLoaders(node: ts.Node): void {
      if (ts.isVariableDeclaration(node) && node.initializer) {
        if (
          isNodeModuleRequireCall(node.initializer) ||
          isNodeModuleDynamicImport(node.initializer)
        ) {
          if (ts.isIdentifier(node.name)) recordNodeModuleNamespace(node.name);
          recordCreateRequireBindings(node.name);
        } else if (
          ts.isIdentifier(node.initializer) &&
          hasSymbol(nodeModuleNamespaceSymbols, node.initializer)
        ) {
          if (ts.isIdentifier(node.name)) recordNodeModuleNamespace(node.name);
          recordCreateRequireBindings(node.name);
        }
        if (isLoaderAlias(node)) {
          const loader = loaderForExpression(node.initializer);
          const symbol = checker?.getSymbolAtLocation(node.name);
          if (loader && symbol) commonJsLoaderSymbols.set(symbol, loader);
          if (loader && !symbol) unboundLoaderAliases.set(node.name.text, loader);
        }
      }
      ts.forEachChild(node, discoverLoaders);
    }
    discoverLoaders(ast);
    const isUnrecognizedLoaderBinding = (node: ts.Node): boolean =>
      bindsLoaderName(node) && !hasSymbol(createRequireSymbols, node.name);
    const isLoaderReference = (node: ts.Node): boolean => {
      if (isImportMeta(node) || namesLoaderMember(node)) return true;
      if (ts.isIdentifier(node) && !isIdentifierReference(node)) return false;
      return (
        (ts.isIdentifier(node) ||
          ts.isPropertyAccessExpression(node) ||
          ts.isCallExpression(node)) &&
        (loaderForExpression(node) !== null || isNodeCreateRequire(node))
      );
    };
    const escapesLoader = (node: ts.Node): boolean => {
      const parent = node.parent;
      if (ts.isTypeOfExpression(parent)) return false;
      if (isImportMeta(node)) {
        return !ts.isPropertyAccessExpression(parent) || parent.expression !== node;
      }
      if (ts.isCallExpression(parent) && parent.expression === node) {
        return loaderForExpression(node) === null && !isNodeCreateRequire(node);
      }
      if (
        ts.isPropertyAccessExpression(parent) &&
        parent.expression === node &&
        parent.name.text === 'resolve'
      ) {
        return loaderForExpression(node) === null;
      }
      return !(
        ts.isVariableDeclaration(parent) &&
        parent.initializer === node &&
        isLoaderAlias(parent) &&
        loaderForExpression(node) !== null
      );
    };
    const resolvedSpecifierLiterals = new Set<ts.Node>();
    const recordSpecifierEdges = (literal: ts.Node, found: ImportEdge[]): ImportEdge[] => {
      if (found.some((edge) => edge.kind === 'repository' || edge.kind === 'external')) {
        resolvedSpecifierLiterals.add(literal);
      }
      return found;
    };
    for (const node of ast.statements) {
      if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
        edges.push(
          ...recordSpecifierEdges(
            node.moduleSpecifier,
            resolvedEdges({
              specifier: node.moduleSpecifier.text,
              names: importNames(node),
              followAll: false,
              typeOnly: importIsTypeOnly(node),
              containingFile: absoluteFile,
              context,
            }),
          ),
        );
      }
      if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference) &&
        node.moduleReference.expression &&
        ts.isStringLiteralLike(node.moduleReference.expression)
      ) {
        edges.push(
          ...recordSpecifierEdges(
            node.moduleReference.expression,
            resolvedEdges({
              specifier: node.moduleReference.expression.text,
              names: [{ name: 'default', typeOnly: node.isTypeOnly }],
              followAll: false,
              typeOnly: node.isTypeOnly,
              containingFile: absoluteFile,
              context,
            }),
          ),
        );
      }
      if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
        if (!ts.isStringLiteralLike(node.moduleSpecifier)) continue;
        const names =
          node.exportClause && ts.isNamedExports(node.exportClause)
            ? node.exportClause.elements.map((element) => ({
                name: element.propertyName?.text ?? element.name.text,
                typeOnly: node.isTypeOnly || element.isTypeOnly,
              }))
            : [];
        edges.push(
          ...recordSpecifierEdges(
            node.moduleSpecifier,
            resolvedEdges({
              specifier: node.moduleSpecifier.text,
              names,
              followAll: !node.exportClause,
              typeOnly:
                node.isTypeOnly ||
                (!!node.exportClause &&
                  ts.isNamedExports(node.exportClause) &&
                  node.exportClause.elements.length > 0 &&
                  node.exportClause.elements.every((element) => element.isTypeOnly)),
              containingFile: absoluteFile,
              context,
            }),
          ),
        );
      }
    }
    function visit(node: ts.Node): void {
      if (isUnrecognizedLoaderBinding(node) || (isLoaderReference(node) && escapesLoader(node))) {
        edges.push({ kind: 'loader-escape', expression: node.getText(ast), typeOnly: false });
      }
      if (ts.isCallExpression(node) && node.arguments.length >= 1) {
        const loader = loaderForExpression(node.expression);
        const argument = node.arguments[0];
        if (loader && argument !== undefined) {
          if (loader.kind === 'source-file' && ts.isStringLiteralLike(argument)) {
            edges.push(
              ...recordSpecifierEdges(
                argument,
                resolvedEdges({
                  specifier: argument.text,
                  names: [],
                  followAll: false,
                  typeOnly: false,
                  containingFile: absoluteFile,
                  context,
                }),
              ),
            );
          } else {
            edges.push(
              ts.isStringLiteralLike(argument)
                ? {
                    kind: 'unprovable-base',
                    expression: node.getText(ast),
                    specifier: argument.text,
                    typeOnly: false,
                  }
                : { kind: 'nonliteral-dynamic', expression: node.getText(ast), typeOnly: false },
            );
          }
        }
      }
      if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        (node.arguments.length === 1 || node.arguments.length === 2)
      ) {
        const argument = node.arguments[0];
        if (argument !== undefined && ts.isStringLiteralLike(argument)) {
          edges.push(
            ...recordSpecifierEdges(
              argument,
              resolvedEdges({
                specifier: argument.text,
                names: [],
                followAll: false,

                typeOnly: false,
                containingFile: absoluteFile,
                context,
              }),
            ),
          );
        } else {
          edges.push({
            kind: 'nonliteral-dynamic',
            expression: node.getText(ast),
            typeOnly: false,
          });
        }
      }
      if (ts.isImportTypeNode(node)) {
        const argument = node.argument;
        if (ts.isLiteralTypeNode(argument) && ts.isStringLiteralLike(argument.literal)) {
          edges.push(
            ...recordSpecifierEdges(
              argument.literal,
              node.qualifier
                ? resolvedQualifiedImportType({
                    specifier: argument.literal.text,
                    segments: entityNameSegments(node.qualifier),
                    containingFile: absoluteFile,
                    context,
                  })
                : resolvedEdges({
                    specifier: argument.literal.text,
                    names: [],
                    followAll: false,
                    typeOnly: true,
                    containingFile: absoluteFile,
                    context,
                  }),
            ),
          );
        } else {
          edges.push({
            kind: 'nonliteral-dynamic',
            expression: argument.getText(ast),
            typeOnly: true,
          });
        }
      }
      const specifier = pathLiteralSpecifier(node);
      if (specifier !== undefined && !resolvedSpecifierLiterals.has(node)) {
        edges.push({
          kind: 'path-literal',
          specifier,
          line: ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1,
        });
      }
      ts.forEachChild(node, visit);
    }
    ts.forEachChild(ast, visit);
    return edges;
  };
  const releaseIsolatedPrograms = () => {
    for (const cached of semanticByConfiguration.values()) cached.isolated.clear();
  };
  const releaseSemanticPrograms = () => {
    for (const [key, cached] of semanticByConfiguration) {
      if (!memo || key !== retainedConfiguration || !cached.pristine) {
        cached.configured = null;
        cached.previousProgram = undefined;
        cached.programRecords = new Map();
        cached.pristine = false;
      }
    }
    releaseIsolatedPrograms();
    sourceFiles.clear();
    moduleFacts.clear();
  };
  return {
    snapshotObservations() {
      return { identity, signatures: observations.signatures };
    },
    implementedFunctionExportNames(file) {
      try {
        return listImplementedFunctionExportNames(file);
      } finally {
        releaseSemanticPrograms();
      }
    },
    staticCallsTo({ files, callee }) {
      try {
        return listStaticCalls({ files, callee });
      } finally {
        releaseSemanticPrograms();
      }
    },
    resolve(file) {
      const location = repositoryPath(canonicalRoot, resolve(canonicalRoot, file));
      const snapshotResolution = snapshotResolutions?.get(location);
      if (snapshotResolution) return snapshotResolution;
      let variants = memoizedResolutions?.get(location);
      const reused = variants?.find((variant) => observations.holds(variant.records));
      if (reused) {
        snapshotResolutions?.set(location, reused.edges);
        return reused.edges;
      }
      const resolution = observations.record(() => {
        try {
          return resolveFile(file);
        } finally {
          releaseSemanticPrograms();
        }
      });
      if (memoizedResolutions) {
        if (!variants) {
          variants = [];
          memoizedResolutions.set(location, variants);
        }
        variants.unshift({ records: resolution.records, edges: resolution.value });
        variants.length = Math.min(variants.length, maximumMemoizedVariants);
        snapshotResolutions?.set(location, resolution.value);
      }
      return resolution.value;
    },
  };
}

export function resolveTypeScriptImports({
  repoRoot,
  file,
}: {
  readonly repoRoot: string;
  readonly file: string;
}): ImportEdge[] {
  return createTypeScriptImportResolver({ repoRoot }).resolve(file);
}
