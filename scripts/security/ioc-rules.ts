import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

export type JsonRecord = { readonly [key: string]: unknown };

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null;
const fieldOf = (value: unknown, key: string): unknown =>
  isRecord(value) ? value[key] : undefined;

export type IocFinding = {
  readonly severity: string;
  readonly scope: string;
  readonly type: string;
  readonly ruleId: string;
  readonly path: string;
  readonly message: string;
  readonly details: JsonRecord;
};

interface UnreadablePath {
  readonly path: string;
  readonly code: string;
}

type PathPresence =
  | { readonly kind: 'absent' }
  | { readonly kind: 'present' }
  | ({ readonly kind: 'unreadable' } & UnreadablePath);

interface FileWalk {
  readonly files: string[];
  readonly unreadable: UnreadablePath[];
}

export type IocScanResult<Metadata> = {
  readonly findings: IocFinding[];
  readonly metadata: Metadata & { readonly skipped: string[] };
};

export type PackageFreePatchedDependencies =
  | { readonly kind: 'unreadable'; readonly line: number }
  | { readonly kind: 'read'; readonly targets: ReadonlyMap<string, string> };

type DropperMatch = {
  readonly ruleId: string;
  readonly severity: string;
  readonly summary: string;
};

type DependencySpec = { readonly name: string; readonly spec: string; readonly field: string };

type HunkLine = { readonly text: string; readonly side: 'added' | 'removed' | null };

type HunkToken = { readonly token: string; readonly changed: boolean };

type PatchSection = {
  diffFromPath: string | null;
  diffToPath: string | null;
  toPath: string | null;
  renameTo: string | null;
  newFileMode: string | null;
  hunks: HunkLine[][];
};

type PatchLifecycleKind =
  | 'script-key'
  | 'manifest-rename'
  | 'manifest-creation'
  | 'value-without-key'
  | 'native-build-rename'
  | 'native-build-creation'
  | 'gypfile-key';

type PatchLifecycleMatch = {
  readonly ruleId: string;
  readonly patchedPath: string;
  readonly kind: PatchLifecycleKind;
  readonly scriptName: string | null;
};

type LifecycleDriftOptions = {
  readonly nodeModulesRoot?: string;
  readonly workspaceYamlPath?: string;
  readonly metadata?: { readonly skipped: string[] };
};

type FindFilesOptions = {
  readonly includeFile: (filePath: string) => boolean;
  readonly ignoreDirectory?: (dirName: string, entryPath: string) => boolean;
  readonly maxDepth?: number;
};

const installedJsYaml = await import('js-yaml').catch((error: unknown) => {
  if (isRecord(error) && error.code === 'ERR_MODULE_NOT_FOUND') {
    return null;
  }
  throw error;
});

export function parseDependencyConfiguration(text: string): JsonRecord {
  if (installedJsYaml === null) {
    throw new Error('js-yaml is not installed; only the --patches scan runs without packages');
  }
  const configuration = installedJsYaml.load(text);
  if (!isRecord(configuration) || Array.isArray(configuration)) {
    throw new Error('Dependency configuration must be a YAML mapping');
  }
  return configuration;
}

const TEXT_FILE_LIMIT_BYTES = 1024 * 1024;
const LOCKFILE_LIMIT_BYTES = 25 * 1024 * 1024;

export const manifestDependencySections = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const;

const DEPENDENCY_FIELDS = [...manifestDependencySections, 'overrides', 'resolutions'];

const LIFECYCLE_SCRIPT_NAMES: readonly string[] = [
  'preinstall',
  'install',
  'postinstall',
  'prepare',
];
const PATCH_REPORTED_KEYS = ['scripts', ...LIFECYCLE_SCRIPT_NAMES];
const HUNK_LINE_SIDES: { readonly [prefix: string]: 'added' | 'removed' } = {
  '+': 'added',
  '-': 'removed',
};
const MARKDOWN_HEADING_LINE = /^[ \t]*(?:#{1,6}(?:[ \t]|$)|=+[ \t]*$|-+[ \t]*$)/;
const REVIEW_ENTRY_HEADING = /^### \S.*$/;
const REVIEW_SECTION_UNREADABLE = /<|`{3}|~{3}|[\u0000\r\u0085\u2028\u2029\uFEFF\uFFFD]/u;
const LINE_OUTSIDE_LIST_ITEM_CONTENT = /^ ?[^ \t]/;
const BLANK_LINE = /^[ \t]*$/;
const PATCH_LIFECYCLE_MESSAGES: {
  readonly [Kind in PatchLifecycleKind]: (match: PatchLifecycleMatch) => string;
} = {
  'script-key': ({ scriptName, patchedPath }) =>
    `adds or changes the ${scriptName} key in ${patchedPath}, which sets package lifecycle scripts`,
  'manifest-rename': ({ patchedPath }) =>
    `renames a file into ${patchedPath}, replacing the package manifest`,
  'manifest-creation': ({ patchedPath }) =>
    `creates ${patchedPath} as a new file, replacing the package manifest`,
  'value-without-key': ({ patchedPath }) =>
    `adds a value to ${patchedPath} whose key is outside the hunk, so a lifecycle script change cannot be ruled out`,
  'native-build-rename': ({ patchedPath }) =>
    `renames a file into ${patchedPath}, and a package-root binding.gyp makes pnpm run node-gyp rebuild as the install script`,
  'native-build-creation': ({ patchedPath }) =>
    `creates ${patchedPath} as a new file, and a package-root binding.gyp makes pnpm run node-gyp rebuild as the install script`,
  'gypfile-key': ({ patchedPath }) =>
    `adds, changes, or removes the gypfile key in ${patchedPath}, which decides whether pnpm runs node-gyp rebuild when the package has a binding.gyp`,
};

const PACKAGE_IOC_RULES = [
  {
    id: 'node-ipc-peacenotwar',
    packageName: 'node-ipc',
    affectedVersions: ['10.1.1', '10.1.2'],
    severity: 'critical',
    summary: 'node-ipc compromised protestware releases',
  },
  {
    id: 'ua-parser-js-account-takeover',
    packageName: 'ua-parser-js',
    affectedVersions: ['0.7.29', '0.8.0', '1.0.0'],
    severity: 'critical',
    summary: 'ua-parser-js account-takeover malware releases',
  },
  {
    id: 'coa-account-takeover',
    packageName: 'coa',
    affectedVersions: ['2.0.3', '2.0.4', '2.1.1', '2.1.3', '3.0.1'],
    severity: 'critical',
    summary: 'coa account-takeover malware releases',
  },
  {
    id: 'rc-account-takeover',
    packageName: 'rc',
    affectedVersions: ['1.2.9', '1.3.9', '2.3.9'],
    severity: 'critical',
    summary: 'rc account-takeover malware releases',
  },
  {
    id: 'event-stream-flatmap-stream',
    packageName: 'flatmap-stream',
    affectedVersions: ['0.1.1'],
    severity: 'critical',
    summary: 'event-stream dependency-confusion malware payload',
  },
];

const PACKAGE_INDICATOR_RULES = [
  {
    id: 'shai-hulud-style-package',
    pattern: /(?:^|[/@._-])(?:mini[-_]?shai[-_]?hulud|shai[-_]?hulud)(?:$|[/@._-])/i,
    severity: 'critical',
    summary: 'Shai-Hulud or Mini Shai-Hulud style package indicator',
  },
  {
    id: 'miasma-style-package',
    pattern: /(?:^|[/@._-])miasma(?:$|[/@._-])/i,
    severity: 'critical',
    summary: 'Miasma-style package indicator',
  },
  {
    id: 'sandworm-style-package',
    pattern: /(?:^|[/@._-])sandworm(?:$|[/@._-])/i,
    severity: 'critical',
    summary: 'SANDWORM-style package indicator',
  },
  {
    id: 'gh-token-monitor-package',
    pattern: /(?:^|[/@._-])gh[-_]?token[-_]?monitor(?:$|[/@._-])/i,
    severity: 'critical',
    summary: 'gh-token-monitor persistence indicator',
  },
];

const C2_DOMAIN_PATTERNS = [
  /webhook[.]site/i,
  /(?:^|[^\w.-])oast[.]fun(?:$|[^\w.-])/i,
  /(?:^|[^\w.-])interact[.]sh(?:$|[^\w.-])/i,
  /(?:^|[^\w.-])requestbin[.](?:com|net)(?:$|[^\w.-])/i,
  /(?:^|[^\w.-])pipedream[.]net(?:$|[^\w.-])/i,
];

const BASE64_DECODE_PATTERN =
  /\b(?:base64\s+(?:--decode|-d)|atob\s*\(|from\s*\([^)]*base64|certutil(?:\.exe)?\s+-decode|powershell(?:\.exe)?\s+-(?:e|enc|encodedcommand))\b/i;
const EVAL_EXEC_PATTERN =
  /\b(?:eval\s*\(|new\s+Function\s*\(|child_process|execSync\s*\(|exec\s*\(|spawn\s*\(|node\s+-e|bash\s+-c|sh\s+-c|powershell(?:\.exe)?)\b/i;
const NETWORK_EXFIL_PATTERN =
  /\b(?:curl|wget|Invoke-WebRequest|iwr|XMLHttpRequest|https?\.request)\b|\bfetch\s*\(/i;
const CREDENTIAL_SOURCE_PATTERN =
  /\b(?:gh\s+auth\s+token|GITHUB_TOKEN|NPM_TOKEN|NODE_AUTH_TOKEN|\.npmrc|_authToken|npm\s+token|\.aws\/credentials|process\.env|secrets\.)\b/i;
const PERSISTENCE_PATTERN =
  /\b(?:gh[-_]?token[-_]?monitor|systemctl\s+--user\s+enable|launchctl\s+(?:load|bootstrap)|crontab\s+-l)\b/i;

const REPO_SCRIPT_EXTENSIONS = new Set([
  '.bash',
  '.cjs',
  '.cmd',
  '.js',
  '.json',
  '.mjs',
  '.ps1',
  '.sh',
  '.ts',
  '.yaml',
  '.yml',
]);

const CONFIG_FILE_EXTENSIONS = new Set(['.json', '.jsonc', '.yaml', '.yml']);
const KNOWN_CONFIG_FILE_NAME_PATTERN =
  /^(?:settings|mcp|hooks?|tasks)(?:\.[\w-]+)*\.(?:json|jsonc|ya?ml)$/i;

const SECURITY_SCANNER_SIGNATURE_FILES = new Set([
  'scripts/security/ioc-rules.ts',
  'scripts/security/scan-supply-chain-ioc.ts',
  'scripts/security/ioc-rules.test.ts',
]);

function createFinding({
  severity,
  scope = 'repo',
  type,
  ruleId,
  path: findingPath,
  message,
  details = {},
}: {
  readonly severity: string;
  readonly scope?: string;
  readonly type: string;
  readonly ruleId: string;
  readonly path: string;
  readonly message: string;
  readonly details?: JsonRecord | undefined;
}): IocFinding {
  return {
    severity,
    scope,
    type,
    ruleId,
    path: findingPath,
    message,
    details,
  };
}

export function scanRepoForIocs(
  repoRoot: string,
  options: Omit<LifecycleDriftOptions, 'metadata'> = {},
): IocScanResult<{ readonly repoRoot: string }> {
  const root = path.resolve(repoRoot);
  const findings: IocFinding[] = [];
  const metadata: { readonly repoRoot: string; readonly skipped: string[] } = {
    repoRoot: root,
    skipped: [],
  };

  const workspaceScan = scanWorkspaceDependencies(root);
  findings.push(...scanPackageManifests(root));
  findings.push(...workspaceScan.findings);
  findings.push(...scanLockfile(root));
  findings.push(...scanDropperSurfaces(root, workspaceScan.patchTargets));
  findings.push(...scanLifecycleScriptDrift(root, { ...options, metadata }));

  return { findings: findings.filter(firstOfEachFinding()), metadata };
}

export function scanPatchesForIocs(repoRoot: string): IocScanResult<{ readonly repoRoot: string }> {
  const root = path.resolve(repoRoot);
  const relativePath = 'pnpm-workspace.yaml';
  const findings: IocFinding[] = [];
  const read = safeReadText(path.join(root, relativePath));
  const workspace = read.kind === 'read' ? readPackageFreePatchedDependencies(read.text) : null;
  if (workspace === null) {
    findings.push(createConfigurationUnreadableFinding(relativePath));
  } else if (workspace.kind === 'unreadable') {
    findings.push(
      createConfigurationUnreadableFinding(relativePath, {
        message: `${relativePath} line ${workspace.line} is outside the YAML that the package-free patch scan reads. ${PACKAGE_FREE_WORKSPACE_FORM}`,
        details: { line: workspace.line },
      }),
    );
  }
  const targets = workspace?.kind === 'read' ? workspace.targets : new Map<string, string>();
  findings.push(...scanPatchFiles(root, targets));
  return { findings: dedupeFindings(findings), metadata: { repoRoot: root, skipped: [] } };
}

const PACKAGE_FREE_WORKSPACE_FORM =
  'Write top-level keys unquoted at column 0 with empty or plain values, use no tabs, flow collections, anchors, aliases, tags, or multi-line values, and write patchedDependencies as one block mapping of plain or simply quoted strings.';
const PACKAGE_FREE_UNREADABLE_CHARACTERS =
  /[\u0000-\u0009\u000B-\u001F\u007F\u0085\u2028\u2029\uFEFF{}[\]]/;
const PACKAGE_FREE_TOP_LEVEL_LINE = /^([A-Za-z][A-Za-z0-9]*):(?:$| +(.*)$)/;
const PACKAGE_FREE_PLAIN_SCALAR = '[A-Za-z0-9._/][A-Za-z0-9._/@+-]*';
const PACKAGE_FREE_SCALAR = `'([^']*)'|"([^"\\\\]*)"|(${PACKAGE_FREE_PLAIN_SCALAR})`;
const PACKAGE_FREE_ENTRY = new RegExp(
  `^(?:${PACKAGE_FREE_SCALAR}): +(?:${PACKAGE_FREE_SCALAR})(?: +#.*)? *$`,
);
const YAML_NON_STRING_PLAIN_SCALARS = [
  /^(?:~|null|Null|NULL|true|True|TRUE|false|False|FALSE)$/,
  /^[-+]?(?:0b[01_]+|0o[0-7_]+|0x[0-9a-fA-F_]+)$/,
  /^[-+]?[0-9][0-9_]*(?:\.[0-9_]*)?(?:[eE][-+]?[0-9]+)?$/,
  /^[-+]?\.[0-9_]+(?:[eE][-+]?[0-9]+)?$/,
  /^[-+]?\.(?:inf|Inf|INF)$/,
  /^\.(?:nan|NaN|NAN)$/,
];

export function readPackageFreePatchedDependencies(
  workspaceYaml: string,
): PackageFreePatchedDependencies {
  const targets = new Map<string, string>();
  let sawTopLevelKey = false;
  let sawPatchedDependencies = false;
  let block: { indent: number | null } | null = null;

  for (const [index, rawLine] of workspaceYaml.split('\n').entries()) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const unreadable: PackageFreePatchedDependencies = { kind: 'unreadable', line: index + 1 };
    if (PACKAGE_FREE_UNREADABLE_CHARACTERS.test(line)) {
      return unreadable;
    }
    if (/^ *(?:#.*)?$/.test(line)) {
      continue;
    }

    if (!line.startsWith(' ')) {
      const topLevel = line.match(PACKAGE_FREE_TOP_LEVEL_LINE);
      const value = topLevel?.[2]?.startsWith('#') ? '' : (topLevel?.[2] ?? '');
      if (!topLevel || (value !== '' && !/^[A-Za-z0-9]/.test(value))) {
        return unreadable;
      }
      sawTopLevelKey = true;
      block = null;
      if (topLevel[1] === 'patchedDependencies') {
        if (sawPatchedDependencies || value !== '') {
          return unreadable;
        }
        sawPatchedDependencies = true;
        block = { indent: null };
      }
      continue;
    }

    if (!sawTopLevelKey) {
      return unreadable;
    }
    if (block === null) {
      continue;
    }

    const indent = line.length - line.trimStart().length;
    const [
      ,
      singleQuotedKey,
      doubleQuotedKey,
      plainKey,
      singleQuotedTarget,
      doubleQuotedTarget,
      plainTarget,
    ] = line.slice(indent).match(PACKAGE_FREE_ENTRY) ?? [];
    const key = singleQuotedKey ?? doubleQuotedKey ?? plainKey;
    const target = singleQuotedTarget ?? doubleQuotedTarget ?? plainTarget;
    if (
      (block.indent !== null && indent !== block.indent) ||
      key === undefined ||
      target === undefined ||
      targets.has(key) ||
      (plainTarget !== undefined && !isPackageFreePlainString(plainTarget))
    ) {
      return unreadable;
    }
    block.indent = indent;
    targets.set(key, target);
  }

  return { kind: 'read', targets };
}

function isPackageFreePlainString(value: string): boolean {
  return /[A-Za-z]/.test(value) && !YAML_NON_STRING_PLAIN_SCALARS.some((rule) => rule.test(value));
}

export function scanHostForIocs(
  options: { readonly homeDir?: string } = {},
): IocScanResult<{ readonly homeDir: string }> {
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const findings: IocFinding[] = [];
  const metadata: { readonly homeDir: string; readonly skipped: string[] } = {
    homeDir,
    skipped: [],
  };

  scanHostConfigPath(path.join(homeDir, '.claude', 'settings.json'), findings, metadata);
  scanHostConfigPath(path.join(homeDir, '.claude', 'settings.local.json'), findings, metadata);
  scanHostDirectory(path.join(homeDir, '.cursor'), findings, metadata);
  scanRogueMcpDirectories(homeDir, findings, metadata);
  scanGhTokenMonitorUnits(homeDir, findings, metadata);

  return { findings, metadata };
}

export function hasBlockingFindings(
  findings: readonly Pick<IocFinding, 'scope' | 'severity'>[],
  scope = 'repo',
): boolean {
  return findings.some(
    (finding) =>
      finding.scope === scope && (finding.severity === 'high' || finding.severity === 'critical'),
  );
}

function parseAllowBuilds(workspaceYaml: string): Set<string> {
  const reviewedPackages = new Set<string>();
  const lines = workspaceYaml.split(/\r?\n/);
  let inAllowBuilds = false;
  let allowBuildsIndent = 0;

  for (const line of lines) {
    if (!inAllowBuilds) {
      const match = line.match(/^(\s*)allowBuilds:\s*(?:#.*)?$/);
      if (match) {
        inAllowBuilds = true;
        allowBuildsIndent = (match[1] ?? '').length;
      }
      continue;
    }

    if (/^\s*(?:#.*)?$/.test(line)) {
      continue;
    }

    const indent = line.match(/^\s*/)?.[0].length ?? 0;
    if (indent <= allowBuildsIndent) {
      break;
    }

    const entry = line.trim().match(/^(?:"([^"]+)"|'([^']+)'|([^:]+)):\s*(?:true|false)\b/);
    if (entry) {
      reviewedPackages.add((entry[1] ?? entry[2] ?? entry[3] ?? '').trim());
    }
  }

  return reviewedPackages;
}

export function detectDropperPatterns(text: string): DropperMatch[] {
  const matches: DropperMatch[] = [];

  if (hasPatternPairNearby(text, BASE64_DECODE_PATTERN, EVAL_EXEC_PATTERN)) {
    matches.push({
      ruleId: 'base64-eval-exec',
      severity: 'high',
      summary: 'base64 decoding combined with eval or process execution',
    });
  }

  if (C2_DOMAIN_PATTERNS.some((pattern) => pattern.test(text))) {
    matches.push({
      ruleId: 'known-c2-domain',
      severity: 'critical',
      summary: 'known callback or exfiltration domain indicator',
    });
  }

  if (NETWORK_EXFIL_PATTERN.test(text) && CREDENTIAL_SOURCE_PATTERN.test(text)) {
    matches.push({
      ruleId: 'credential-exfil-shape',
      severity: 'high',
      summary: 'network command combined with credential source references',
    });
  }

  if (PERSISTENCE_PATTERN.test(text)) {
    matches.push({
      ruleId: 'persistence-command-shape',
      severity: 'high',
      summary: 'persistence command or gh-token-monitor indicator',
    });
  }

  return matches;
}

function hasPatternPairNearby(
  text: string,
  firstPattern: RegExp,
  secondPattern: RegExp,
  maxDistance = 300,
): boolean {
  const firstMatches = findMatchIndexes(text, firstPattern);
  const secondMatches = findMatchIndexes(text, secondPattern);

  return firstMatches.some((firstIndex) =>
    secondMatches.some((secondIndex) => Math.abs(firstIndex - secondIndex) <= maxDistance),
  );
}

function findMatchIndexes(text: string, pattern: RegExp): number[] {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  const globalPattern = new RegExp(pattern.source, flags);
  const indexes: number[] = [];
  let match: RegExpExecArray | null;

  while ((match = globalPattern.exec(text)) !== null) {
    indexes.push(match.index);
    if (match[0] === '') {
      globalPattern.lastIndex += 1;
    }
  }

  return indexes;
}

function scanPackageManifests(root: string): IocFinding[] {
  const findings: IocFinding[] = [];
  const packageJsonFiles = findFiles(root, {
    includeFile: (filePath) => path.basename(filePath) === 'package.json',
    ignoreDirectory: (dirName) =>
      ['.git', 'node_modules', 'dist', 'build', 'coverage', '.turbo'].includes(dirName),
  });
  for (const entry of packageJsonFiles.unreadable.filter(outsidePatches(root))) {
    findings.push(repoPathUnreadable(root, entry));
  }

  for (const packageJsonPath of packageJsonFiles.files) {
    const relativePath = toRepoPath(root, packageJsonPath);
    const read = readJsonFile(packageJsonPath);
    const manifest = read.kind === 'json' ? read.value : undefined;
    if (!isRecord(manifest)) {
      findings.push(
        createFinding({
          severity: 'high',
          type: 'scan-incomplete',
          ruleId: 'repo-package-manifest-unreadable',
          path: relativePath,
          message: `${relativePath} could not be parsed for repository package IOC scanning`,
        }),
      );
      continue;
    }

    findings.push(...detectPackageManifestIocs(relativePath, manifest));
    findings.push(...detectGitAndTarballDependencies(relativePath, manifest));
    findings.push(...detectLifecycleScriptDroppers(relativePath, manifest));
  }

  return findings;
}

function detectPackageManifestIocs(relativePath: string, manifest: JsonRecord): IocFinding[] {
  const findings: IocFinding[] = [];
  for (const { name, spec, field } of enumerateDependencySpecs(manifest)) {
    for (const rule of PACKAGE_IOC_RULES) {
      if (name !== rule.packageName) {
        continue;
      }

      const matchedVersion = rule.affectedVersions.find((version) =>
        dependencySpecMentionsVersion(spec, version),
      );
      if (!matchedVersion) {
        continue;
      }

      findings.push(
        createFinding({
          severity: rule.severity,
          type: 'ioc-package',
          ruleId: rule.id,
          path: relativePath,
          message: `${rule.summary}: ${name}@${matchedVersion} in ${field}`,
          details: { packageName: name, version: matchedVersion, field },
        }),
      );
    }

    for (const rule of PACKAGE_INDICATOR_RULES) {
      if (!rule.pattern.test(name)) {
        continue;
      }

      findings.push(
        createFinding({
          severity: rule.severity,
          type: 'ioc-package',
          ruleId: rule.id,
          path: relativePath,
          message: `${rule.summary}: ${name} in ${field}`,
          details: { packageName: name, field },
        }),
      );
    }
  }

  if (typeof manifest.name === 'string') {
    const packageName = manifest.name;
    for (const rule of PACKAGE_INDICATOR_RULES) {
      if (!rule.pattern.test(packageName)) {
        continue;
      }

      findings.push(
        createFinding({
          severity: rule.severity,
          type: 'ioc-package',
          ruleId: rule.id,
          path: relativePath,
          message: `${rule.summary}: package manifest name ${packageName}`,
          details: { packageName },
        }),
      );
    }
  }

  return findings;
}

function scanWorkspaceDependencies(root: string): {
  findings: IocFinding[];
  patchTargets: ReadonlyMap<string, string>;
} {
  const relativePath = 'pnpm-workspace.yaml';
  const findings: IocFinding[] = [];
  const read = safeReadText(path.join(root, relativePath));
  const configuration = readDependencyConfiguration(read, relativePath, findings);
  const workspace = configuration.kind === 'read' ? configuration.configuration : null;
  if (workspace) {
    findings.push(...detectGitAndTarballDependencies(relativePath, workspace));
  }
  const patchTargets = readPatchedDependencyTargets(workspace, relativePath, findings);
  if (workspace && read.kind === 'read') {
    findings.push(...crossCheckPackageFreeReader(read.text, workspace, relativePath));
  }
  return { findings, patchTargets };
}

function crossCheckPackageFreeReader(
  text: string,
  workspace: JsonRecord,
  relativePath: string,
): IocFinding[] {
  const { targets, isValid } = patchedDependencyStringTargets(workspace);
  if (!isValid) {
    return [];
  }
  const packageFree = readPackageFreePatchedDependencies(text);
  if (packageFree.kind === 'read' && sameTargets(packageFree.targets, targets)) {
    return [];
  }
  const difference =
    packageFree.kind === 'read'
      ? 'returns different patchedDependencies targets than js-yaml'
      : `cannot read line ${packageFree.line}`;
  return [
    createFinding({
      severity: 'high',
      type: 'scan-incomplete',
      ruleId: 'patched-dependencies-reader-mismatch',
      path: relativePath,
      message: `The package-free patch scan that the PR secret scan runs before any install ${difference} of ${relativePath}, so it may not check the patches pnpm applies. ${PACKAGE_FREE_WORKSPACE_FORM}`,
    }),
  ];
}

function sameTargets(
  left: ReadonlyMap<string, string>,
  right: ReadonlyMap<string, string>,
): boolean {
  return (
    left.size === right.size &&
    [...left].every(([selector, target]) => right.get(selector) === target)
  );
}

type ConfigurationRead =
  | { readonly kind: 'read'; readonly configuration: JsonRecord }
  | { readonly kind: 'unreadable' };

function readDependencyConfiguration(
  text: TextRead,
  relativePath: string,
  findings: IocFinding[],
): ConfigurationRead {
  if (text.kind === 'unreadable') {
    findings.push(createConfigurationUnreadableFinding(relativePath));
    return text;
  }
  try {
    return { kind: 'read', configuration: parseDependencyConfiguration(text.text) };
  } catch {
    findings.push(createConfigurationUnreadableFinding(relativePath));
    return unreadable;
  }
}

function createConfigurationUnreadableFinding(
  relativePath: string,
  {
    message = `${relativePath} could not be parsed for dependency-source scanning`,
    details,
  }: { readonly message?: string; readonly details?: JsonRecord } = {},
): IocFinding {
  return createFinding({
    severity: 'high',
    type: 'scan-incomplete',
    ruleId: 'dependency-configuration-unreadable',
    path: relativePath,
    message,
    details,
  });
}

function readPatchedDependencyTargets(
  workspace: JsonRecord | null,
  relativePath: string,
  findings: IocFinding[],
): ReadonlyMap<string, string> {
  const { targets, isValid } = patchedDependencyStringTargets(workspace);
  if (!isValid) {
    findings.push(createConfigurationUnreadableFinding(relativePath));
  }
  return targets;
}

function patchedDependencyStringTargets(workspace: JsonRecord | null): {
  targets: ReadonlyMap<string, string>;
  isValid: boolean;
} {
  const patchedDependencies = workspace?.patchedDependencies ?? {};
  const isMapping = isRecord(patchedDependencies) && !Array.isArray(patchedDependencies);
  const entries = isMapping ? Object.entries(patchedDependencies) : [];
  const targets = new Map(
    entries.filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  );
  return { targets, isValid: isMapping && targets.size === entries.length };
}

function scanLockfile(root: string): IocFinding[] {
  const lockfilePath = path.join(root, 'pnpm-lock.yaml');
  const findings: IocFinding[] = [];
  const relativePath = toRepoPath(root, lockfilePath);
  const lockfileRead = readRequiredLockfile(lockfilePath, relativePath, findings);
  if (lockfileRead.kind === 'unreadable') {
    return findings;
  }
  const lockfileText = lockfileRead.text;

  for (const rule of PACKAGE_IOC_RULES) {
    for (const version of rule.affectedVersions) {
      if (!lockfileMentionsPackageVersion(lockfileText, rule.packageName, version)) {
        continue;
      }

      findings.push(
        createFinding({
          severity: rule.severity,
          type: 'ioc-package',
          ruleId: rule.id,
          path: relativePath,
          message: `${rule.summary}: ${rule.packageName}@${version} in pnpm lockfile`,
          details: { packageName: rule.packageName, version },
        }),
      );
    }
  }

  for (const rule of PACKAGE_INDICATOR_RULES) {
    const packageNames = extractLockfilePackageNames(lockfileText).filter((packageName) =>
      rule.pattern.test(packageName),
    );

    for (const packageName of packageNames) {
      findings.push(
        createFinding({
          severity: rule.severity,
          type: 'ioc-package',
          ruleId: rule.id,
          path: relativePath,
          message: `${rule.summary}: ${packageName} in pnpm lockfile`,
          details: { packageName },
        }),
      );
    }
  }

  const lockfile = readDependencyConfiguration(lockfileRead, relativePath, findings);
  if (lockfile.kind === 'read') {
    findings.push(...detectLockfileExoticResolutions(lockfile.configuration, relativePath));
  }

  return dedupeFindings(findings);
}

function readRequiredLockfile(
  lockfilePath: string,
  relativePath: string,
  findings: IocFinding[],
): TextRead {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(lockfilePath);
  } catch (error) {
    const code = failureCode(error);
    findings.push(
      code === 'ENOENT'
        ? createFinding({
            severity: 'high',
            type: 'scan-incomplete',
            ruleId: 'pnpm-lockfile-missing',
            path: relativePath,
            message: 'pnpm-lock.yaml is required for repository IOC scanning but was not found',
          })
        : createFinding({
            severity: 'high',
            type: 'scan-incomplete',
            ruleId: 'pnpm-lockfile-unreadable',
            path: relativePath,
            message: `pnpm-lock.yaml could not be read for repository IOC scanning (${code})`,
          }),
    );
    return unreadable;
  }

  if (!stat.isFile()) {
    findings.push(
      createFinding({
        severity: 'high',
        type: 'scan-incomplete',
        ruleId: 'pnpm-lockfile-not-file',
        path: relativePath,
        message: 'pnpm-lock.yaml is required for repository IOC scanning but is not a file',
      }),
    );
    return unreadable;
  }

  if (stat.size > LOCKFILE_LIMIT_BYTES) {
    findings.push(
      createFinding({
        severity: 'high',
        type: 'scan-incomplete',
        ruleId: 'pnpm-lockfile-too-large',
        path: relativePath,
        message: 'pnpm-lock.yaml exceeds scanner size limit and was not scanned',
        details: { limitBytes: LOCKFILE_LIMIT_BYTES, sizeBytes: stat.size },
      }),
    );
    return unreadable;
  }

  try {
    return { kind: 'read', text: fs.readFileSync(lockfilePath, 'utf8') };
  } catch {
    findings.push(
      createFinding({
        severity: 'high',
        type: 'scan-incomplete',
        ruleId: 'pnpm-lockfile-unreadable',
        path: relativePath,
        message: 'pnpm-lock.yaml could not be read for repository IOC scanning',
      }),
    );
    return unreadable;
  }
}

function scanDropperSurfaces(
  root: string,
  patchTargets: ReadonlyMap<string, string>,
): IocFinding[] {
  const findings: IocFinding[] = [];
  const taskWalk = findFiles(root, {
    includeFile: (filePath) =>
      filePath.split(path.sep).slice(-2).join('/') === '.vscode/tasks.json',
    ignoreDirectory: repoIgnoreDirectory,
  });
  const cursorWalk = findAgentConfigFiles(path.join(root, '.cursor'), root);
  const claudeWalk = findAgentConfigFiles(path.join(root, '.claude'), root);
  const scriptsWalk = findScriptLikeFiles(path.join(root, 'scripts'), root);
  const githubWalk = findScriptLikeFiles(path.join(root, '.github'), root);
  const walks = [taskWalk, cursorWalk, claudeWalk, scriptsWalk, githubWalk];
  for (const entry of walks.flatMap((walk) => walk.unreadable).filter(outsidePatches(root))) {
    findings.push(repoPathUnreadable(root, entry));
  }
  const taskFiles = taskWalk.files;
  const agentConfigFiles = [...cursorWalk.files, ...claudeWalk.files];
  const repoScriptFiles = [...scriptsWalk.files, ...githubWalk.files].filter(
    (filePath) => !SECURITY_SCANNER_SIGNATURE_FILES.has(toRepoPath(root, filePath)),
  );

  findings.push(...scanPatchFiles(root, patchTargets));

  for (const filePath of new Set([...taskFiles, ...agentConfigFiles, ...repoScriptFiles])) {
    const relativePath = toRepoPath(root, filePath);
    const read = safeReadText(filePath);
    if (read.kind === 'unreadable') {
      findings.push(createUnreadableSurfaceFinding(relativePath));
      continue;
    }
    const { text } = read;

    findings.push(...dropperPatternFindings(text, relativePath));

    if (agentConfigFiles.includes(filePath) && hasSuspiciousMcpDefinition(filePath, text)) {
      findings.push(
        createFinding({
          severity: 'high',
          type: 'agent-config',
          ruleId: 'suspicious-mcp-definition',
          path: relativePath,
          message: `Suspicious MCP or hook definition in ${relativePath}`,
        }),
      );
    }
  }

  return dedupeFindings(findings);
}

function scanPatchFiles(root: string, patchTargets: ReadonlyMap<string, string>): IocFinding[] {
  const findings: IocFinding[] = [];
  const patchEntries = findPatchEntries(path.join(root, 'patches'));
  const reviewedPatches = readReviewedPatches(root, patchTargets);
  const selectorsByPath = new Map<string, string[]>();
  for (const [selector, target] of patchTargets) {
    const file = path.resolve(root, target);
    selectorsByPath.set(file, [...(selectorsByPath.get(file) ?? []), selector]);
  }

  for (const entryPath of patchEntries.unscannable) {
    findings.push(createUnreadableSurfaceFinding(toRepoPath(root, entryPath)));
  }

  for (const filePath of new Set([...patchEntries.files, ...selectorsByPath.keys()])) {
    const relativePath = toRepoPath(root, filePath);
    const read = safeReadFile(filePath);
    if (read.kind === 'unreadable') {
      findings.push(createUnreadableSurfaceFinding(relativePath));
      continue;
    }
    const { bytes } = read;

    const text = bytes.toString('utf8');
    const digest = createHash('sha256').update(bytes).digest('hex');
    findings.push(...dropperPatternFindings(text, relativePath));
    for (const match of detectPatchLifecycleScripts(text)) {
      const refusal =
        match.kind === 'gypfile-key'
          ? patchReviewRefusal(reviewedPatches, selectorsByPath.get(filePath), relativePath, digest)
          : undefined;
      if (refusal === null) continue;
      findings.push(
        createFinding({
          severity: 'high',
          type: 'patch-lifecycle-script',
          ruleId: match.ruleId,
          path: relativePath,
          message: `${relativePath} ${PATCH_LIFECYCLE_MESSAGES[match.kind](match)}${refusal ? '. ' + refusal : ''}`,
          details: { patchedPath: match.patchedPath, scriptName: match.scriptName },
        }),
      );
    }
  }

  return findings;
}

interface PatchApproval {
  readonly patchPath: string;
  readonly digest: string;
  readonly line: number;
}

type PatchReviews =
  | { readonly refusal: string }
  | { readonly sectionLine: number; readonly approvals: ReadonlyMap<string, PatchApproval> };

function patchReviewRefusal(
  reviews: PatchReviews,
  selectors: readonly string[] | undefined,
  file: string,
  digest: string,
): string | null {
  if (!selectors?.length) return 'No package version registers this patch in patchedDependencies';
  if ('refusal' in reviews) return reviews.refusal;
  for (const selector of selectors) {
    const entry = reviews.approvals.get(selector);
    if (!entry)
      return `SECURITY.md:${reviews.sectionLine}: missing patch review for a registered package version`;
    if (entry.patchPath !== file)
      return `SECURITY.md:${entry.line}: review names a different patch path`;
    if (entry.digest !== digest)
      return `SECURITY.md:${entry.line}: reviewed SHA-256 differs from patch bytes`;
  }
  return null;
}

interface ReviewBoundary {
  readonly indent: string;
  readonly ends: (line: string) => boolean;
  readonly ambiguous?: boolean;
  readonly htmlComment?: boolean;
}

const htmlCommentEnd = /--!?>/u;

const delimitedHtml = [
  [/^<(?:pre|script|style|textarea)(?=[ \t>]|$)/iu, /<\/(?:pre|script|style|textarea)>/iu],
  [/^<!--/u, htmlCommentEnd],
  [/^<\?/u, /\?>/u],
  [/^<!\[CDATA\[/u, /\]\]>/u],
  [/^<![A-Z]/u, />/u],
] as const;

function outsideBlock(line: string): ReviewBoundary | undefined {
  const indent = /^ {0,3}/u.exec(line)?.[0] ?? '';
  const start = line.slice(indent.length);
  const fenceMatch = /^(?:(`{3}`*)[^`]*|(~{3}~*).*)$/u.exec(start);
  const fence = fenceMatch?.[1] ?? fenceMatch?.[2];
  if (fence)
    return {
      indent,
      ends: (candidate) => {
        const marker = /^ {0,3}(`+|~+)[ \t]*$/u.exec(candidate)?.[1];
        return marker?.startsWith(fence) === true;
      },
    };
  for (const [open, close] of delimitedHtml) {
    if (open.test(start))
      return close.test(start)
        ? undefined
        : {
            indent,
            htmlComment: close === htmlCommentEnd,
            ends: (candidate) => close.test(candidate),
          };
  }
  if (/^<\/?[a-z]/iu.test(start))
    return { indent, ends: (candidate) => BLANK_LINE.test(candidate), ambiguous: true };
  return undefined;
}

function readReviewedPatches(
  root: string,
  activePatches: ReadonlyMap<string, string>,
): PatchReviews {
  const approvals = new Map<string, PatchApproval>();
  const file = path.join(root, 'SECURITY.md');
  try {
    if (!fs.lstatSync(file).isFile()) return { refusal: 'SECURITY.md must be a regular file' };
  } catch {
    return { refusal: 'SECURITY.md is missing or unreadable' };
  }
  const read = safeReadText(file);
  if (read.kind === 'unreadable')
    return { refusal: 'SECURITY.md is unreadable or exceeds the review size limit' };
  const lines = read.text.replace(/\r\n/gu, '\n').split('\n');
  let sectionLine = 0;
  let inSection = false;
  let block: ReviewBoundary | undefined;
  const detailsTag = /<\/?details(?=[ \t/>]|$)/iu;
  const ambiguousDetails = 'ambiguous details tag before the Dependency reviews heading';
  let detailsDepth = 0;
  let plainParagraph = true;
  const lastCandidate = lines.lastIndexOf('## Dependency reviews');
  let selector: string | undefined;
  let patchPath: string | undefined;
  const seen = new Set<string>();
  for (const [index, line] of lines.entries()) {
    const location = 'SECURITY.md:' + (index + 1) + ': ';
    if (!sectionLine && /[\u0000\r\u0085\u2028\u2029\uFEFF\uFFFD]/u.test(line))
      return { refusal: location + 'ambiguous character before the Dependency reviews heading' };
    if (
      (block?.htmlComment || (!block && !inSection && /^ {0,3}<!--/u.test(line))) &&
      htmlCommentEnd.exec(line)?.[0] === '--!>'
    )
      return {
        refusal: location + 'ambiguous HTML comment ending before the Dependency reviews heading',
      };
    if (BLANK_LINE.test(line)) plainParagraph = true;
    if (block) {
      if (
        (!BLANK_LINE.test(line) && !line.startsWith(block.indent)) ||
        (block.ambiguous && (/^ {0,3}(?:`{3}|~{3}|<|## )/u.test(line) || detailsTag.test(line)))
      )
        return {
          refusal: location + 'ambiguous Markdown block before the Dependency reviews heading',
        };
      if (block.ends(line)) {
        if (detailsTag.test(line)) return { refusal: location + ambiguousDetails };
        block = undefined;
      }
      continue;
    }
    if (line.startsWith('## ')) {
      if (inSection && index > lastCandidate) break;
      if (detailsTag.test(line)) return { refusal: location + ambiguousDetails };
      inSection = line === '## Dependency reviews';
      if (inSection) {
        if (detailsDepth)
          return { refusal: location + 'Dependency reviews must be outside a details element' };
        if (sectionLine) return { refusal: location + 'duplicate Dependency reviews section' };
        sectionLine = index + 1;
      }
      continue;
    }
    if (!inSection) {
      // Recognize ordinary inline code only inside an unambiguous paragraph.
      plainParagraph &&=
        !line.includes('``') &&
        !line.includes('\\') &&
        !/[`<]/u.test(line.replace(/`[^`]*`/gu, ''));
      if (/^ {0,3}<details(?:[ \t]+[^<>]*)?>[ \t]*$/iu.test(line)) {
        detailsDepth++;
      } else if (/^ {0,3}<\/details>[ \t]*$/iu.test(line)) {
        detailsDepth = Math.max(0, detailsDepth - 1);
        if (!detailsDepth) block = outsideBlock(line);
      } else if (detailsDepth && /^ {0,3}<summary>[^<>]*<\/summary>[ \t]*$/iu.test(line)) {
        continue;
      } else if (!plainParagraph && detailsTag.test(line)) {
        return { refusal: location + ambiguousDetails };
      } else {
        block = outsideBlock(line);
      }
      continue;
    }
    if (REVIEW_SECTION_UNREADABLE.test(line))
      return {
        refusal: location + 'unsupported markup or control character in Dependency reviews',
      };
    if (MARKDOWN_HEADING_LINE.test(line) && !REVIEW_ENTRY_HEADING.test(line))
      return { refusal: location + 'unexpected heading in Dependency reviews' };
    if (line.startsWith('###')) {
      const entry = /^### (\S+) (\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?)$/u.exec(line);
      selector = entry ? `${entry[1]}@${entry[2]}` : undefined;
      patchPath = undefined;
      if (selector) {
        if (seen.has(selector))
          return { refusal: location + 'duplicate package version in Dependency reviews' };
        seen.add(selector);
      }
    } else if (LINE_OUTSIDE_LIST_ITEM_CONTENT.test(line)) {
      patchPath = selector ? /^- \*\*Patch\.\*\* `([^`]+)` \S/u.exec(line)?.[1] : undefined;
      if (
        patchPath &&
        (path.win32.parse(patchPath).root !== '' ||
          patchPath.includes('\\') ||
          patchPath.split('/').includes('..'))
      )
        return {
          refusal: location + 'Patch must name a repository-relative path without parent traversal',
        };
    }
    if (
      selector &&
      activePatches.has(selector) &&
      line.trimStart().startsWith('Reviewed patch SHA-256:')
    ) {
      if (!patchPath)
        return {
          refusal: location + 'digest must belong to a Patch bullet with its path and explanation',
        };
      const hash = /^  Reviewed patch SHA-256: `([a-f0-9]{64})`$/u.exec(line)?.[1];
      if (
        !hash ||
        !BLANK_LINE.test(lines[index - 1] ?? '') ||
        !BLANK_LINE.test(lines[index + 1] ?? '')
      )
        return {
          refusal:
            location +
            'digest must be a separate, two-space-indented paragraph with a lowercase SHA-256',
        };
      if (approvals.has(selector)) return { refusal: location + 'duplicate reviewed digest' };
      approvals.set(selector, { patchPath, digest: hash, line: index + 1 });
    }
  }
  if (!sectionLine)
    return { refusal: 'SECURITY.md:1: missing top-level Dependency reviews section' };
  return { sectionLine, approvals };
}

function dropperPatternFindings(text: string, relativePath: string): IocFinding[] {
  return detectDropperPatterns(text).map((match) =>
    createFinding({
      severity: match.severity,
      type: 'dropper-pattern',
      ruleId: match.ruleId,
      path: relativePath,
      message: `${match.summary} in ${relativePath}`,
    }),
  );
}

function detectPatchLifecycleScripts(text: string): PatchLifecycleMatch[] {
  const matches: PatchLifecycleMatch[] = [];
  const sections = [
    ...parsePatchSections(text, { legacyFileHeaders: false }),
    ...parsePatchSections(text, { legacyFileHeaders: true }),
  ];
  for (const section of sections) {
    const buildFilePath = findPatchedPath(section, {
      fileName: 'binding.gyp',
      dropStreamSuffix: true,
    });
    if (buildFilePath) {
      const nativeBuildMatch = {
        ruleId: 'patch-adds-native-build',
        patchedPath: buildFilePath,
        scriptName: null,
      };
      if (buildFilePath === section.renameTo) {
        matches.push({ ...nativeBuildMatch, kind: 'native-build-rename' });
      } else if (section.newFileMode !== null) {
        matches.push({ ...nativeBuildMatch, kind: 'native-build-creation' });
      }
    }

    const patchedPath = findPatchedPath(section, { fileName: 'package.json' });
    if (!patchedPath) {
      continue;
    }
    const lifecycleMatch = { ruleId: 'patch-adds-lifecycle-script', patchedPath };
    if (patchedPath === section.renameTo) {
      matches.push({ ...lifecycleMatch, kind: 'manifest-rename', scriptName: null });
    } else if (section.newFileMode !== null) {
      matches.push({ ...lifecycleMatch, kind: 'manifest-creation', scriptName: null });
    }

    for (const hunk of section.hunks) {
      const addedTokens = tokenizeHunk(hunk, 'added');
      const removedGypfileKeys = findChangedBuildTriggerKeys(tokenizeHunk(hunk, 'removed')).filter(
        (name) => name === 'gypfile',
      );
      for (const name of [...findChangedBuildTriggerKeys(addedTokens), ...removedGypfileKeys]) {
        matches.push(
          name === 'gypfile'
            ? {
                ruleId: 'patch-adds-native-build',
                patchedPath,
                kind: 'gypfile-key',
                scriptName: null,
              }
            : { ...lifecycleMatch, kind: 'script-key', scriptName: name },
        );
      }
      if (hasAddedValueWithoutKey(addedTokens)) {
        matches.push({ ...lifecycleMatch, kind: 'value-without-key', scriptName: null });
      }
    }
  }
  return matches;
}

function findPatchedPath(
  section: PatchSection,
  {
    fileName,
    dropStreamSuffix = false,
  }: { readonly fileName: string; readonly dropStreamSuffix?: boolean },
): string | undefined {
  return [section.renameTo, section.toPath, section.diffToPath].find(
    (candidatePath): candidatePath is string =>
      candidatePath !== null &&
      candidatePath !== '' &&
      resolvesToFileName({ candidatePath, fileName, dropStreamSuffix }),
  );
}

function resolvesToFileName({
  candidatePath,
  fileName,
  dropStreamSuffix,
}: {
  readonly candidatePath: string;
  readonly fileName: string;
  readonly dropStreamSuffix: boolean;
}): boolean {
  const lastSegment =
    candidatePath
      .replace(/^[A-Za-z]:/, '')
      .split(/[\\/]/)
      .map((segment) =>
        segment
          .replace(/[. ]+$/, '')
          .replace(/::\$DATA$/i, '')
          .replace(/[. ]+$/, ''),
      )
      .findLast(Boolean) ?? '';
  const comparedName = dropStreamSuffix ? (lastSegment.split(':', 1)[0] ?? '') : lastSegment;
  return (
    comparedName.toLowerCase() === fileName.toLowerCase() ||
    comparedName.toUpperCase() === fileName.toUpperCase()
  );
}

function tokenizeHunk(hunk: readonly HunkLine[], side: 'added' | 'removed'): HunkToken[] {
  return hunk
    .filter((line) => line.side === null || line.side === side)
    .flatMap((line) =>
      [...line.text.matchAll(/"(?:[^"\\]|\\.)*"?|[{}[\]:,]|[^\s"{}[\]:,]+/g)].map(([token]) => ({
        token,
        changed: line.side === side,
      })),
    );
}

function hasAddedValueWithoutKey(tokens: readonly HunkToken[]): boolean {
  const containers: { token: string; tiedToKey: boolean }[] = [];
  let followsKey = false;
  for (const [index, { token, changed }] of tokens.entries()) {
    if (token === ':') {
      continue;
    }
    if (token === ',' || token === '}' || token === ']') {
      if (token !== ',') {
        containers.pop();
      }
      followsKey = false;
      continue;
    }
    if (isKeyAt(tokens, index)) {
      followsKey = true;
      continue;
    }

    const container = containers.at(-1);
    const tiedToKey = followsKey || (container?.token === '[' && container.tiedToKey);
    if (changed && !tiedToKey) {
      return true;
    }
    if (token === '{' || token === '[') {
      containers.push({ token, tiedToKey });
    }
    followsKey = false;
  }
  return false;
}

function findChangedBuildTriggerKeys(tokens: readonly HunkToken[]): string[] {
  const names: string[] = [];
  for (const index of tokens.keys()) {
    const [key, colon, value] = tokens.slice(index, index + 3);
    if (key === undefined || !isKeyAt(tokens, index)) {
      continue;
    }
    const decoded = decodeJsonString(key.token);
    if (
      decoded.kind === 'string' &&
      (PATCH_REPORTED_KEYS.includes(decoded.value) || decoded.value === 'gypfile') &&
      [key, colon, value].some((part) => part?.changed)
    ) {
      names.push(decoded.value);
    }
  }
  return names;
}

function isKeyAt(tokens: readonly HunkToken[], index: number): boolean {
  const current = tokens[index];
  return current !== undefined && current.token.startsWith('"') && tokens[index + 1]?.token === ':';
}

function decodeJsonString(
  token: string,
): { readonly kind: 'string'; readonly value: string } | { readonly kind: 'not-string' } {
  let decoded: unknown;
  try {
    decoded = JSON.parse(token);
  } catch {
    return { kind: 'not-string' };
  }
  return typeof decoded === 'string' ? { kind: 'string', value: decoded } : { kind: 'not-string' };
}

function parsePatchSections(
  text: string,
  { legacyFileHeaders }: { readonly legacyFileHeaders: boolean },
): PatchSection[] {
  const sections: PatchSection[] = [];
  let section = createPatchSection();
  let hunk: HunkLine[] | null = null;
  const lines = text.split('\n');

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (hunk === null) {
      if (line.startsWith('@@')) {
        hunk = [];
        section.hunks.push(hunk);
      } else if (line.startsWith('diff --git ')) {
        if (section.diffFromPath) {
          sections.push(section);
          section = createPatchSection();
        }
        const match = line.match(/^diff --git a\/(.*?) b\/(.*?)\s*$/);
        section.diffFromPath = match?.[1] ?? null;
        section.diffToPath = match?.[2] ?? null;
      } else if (line.startsWith('+++ ')) {
        section.toPath = line.slice('+++ b/'.length).trim();
      } else if (line.startsWith('rename to ')) {
        section.renameTo = line.slice('rename to '.length).trim();
      } else if (line.startsWith('new file mode ')) {
        section.newFileMode = line.slice('new file mode '.length).trim();
      }
      continue;
    }

    if ((legacyFileHeaders && line.startsWith('--- a/')) || !/^(?:[@ +\-\\\r]|$)/.test(line)) {
      sections.push(section);
      section = createPatchSection();
      hunk = null;
      index -= 1;
    } else if (line.startsWith('@')) {
      hunk = [];
      section.hunks.push(hunk);
    } else if (!line.startsWith('\\')) {
      hunk.push({ text: line.slice(1), side: HUNK_LINE_SIDES[line.charAt(0)] ?? null });
    }
  }

  sections.push(section);
  return sections;
}

function createPatchSection(): PatchSection {
  return {
    diffFromPath: null,
    diffToPath: null,
    toPath: null,
    renameTo: null,
    newFileMode: null,
    hunks: [],
  };
}

function createUnreadablePathFinding({
  scope,
  path: shownPath,
  code,
}: {
  readonly scope: 'host' | 'repo';
  readonly path: string;
  readonly code: string;
}): IocFinding {
  const named = shownPath === '.' ? 'The repository root' : shownPath;
  return createFinding({
    severity: 'high',
    scope,
    type: scope === 'host' ? 'host-scan-incomplete' : 'scan-incomplete',
    ruleId: scope === 'host' ? 'host-path-unreadable' : 'repo-path-unreadable',
    path: shownPath,
    message: `${named} is in IOC scan scope but could not be read (${code}), so the scan is incomplete`,
  });
}

function repoPathUnreadable(root: string, entry: UnreadablePath): IocFinding {
  return createUnreadablePathFinding({
    scope: 'repo',
    path: toRepoPath(root, entry.path),
    code: entry.code,
  });
}

function hostPathUnreadable(entry: UnreadablePath): IocFinding {
  return createUnreadablePathFinding({ scope: 'host', path: entry.path, code: entry.code });
}

function failureCode(error: unknown): string {
  const code = fieldOf(error, 'code');
  if (typeof code === 'string') return code;
  const name = fieldOf(error, 'name');
  if (name === undefined || name === null) return 'unknown error';
  return typeof name === 'string' ? name : JSON.stringify(name);
}

function pathPresence(targetPath: string): PathPresence {
  try {
    return fs.statSync(targetPath, { throwIfNoEntry: false }) === undefined
      ? { kind: 'absent' }
      : { kind: 'present' };
  } catch (error) {
    return { kind: 'unreadable', path: targetPath, code: failureCode(error) };
  }
}

function outsidePatches(root: string): (entry: UnreadablePath) => boolean {
  const patchesRoot = path.join(root, 'patches');
  return (entry) =>
    entry.path !== patchesRoot && !entry.path.startsWith(`${patchesRoot}${path.sep}`);
}

function createUnreadableSurfaceFinding(relativePath: string): IocFinding {
  return createFinding({
    severity: 'high',
    type: 'scan-incomplete',
    ruleId: 'repo-surface-unreadable',
    path: relativePath,
    message: `${relativePath} matched IOC scan scope but could not be read within scanner limits`,
  });
}

function detectLifecycleScriptDroppers(relativePath: string, manifest: JsonRecord): IocFinding[] {
  const scripts = manifest.scripts;
  if (!isRecord(scripts)) {
    return [];
  }

  const findings: IocFinding[] = [];
  for (const scriptName of LIFECYCLE_SCRIPT_NAMES) {
    const script = scripts[scriptName];
    if (typeof script !== 'string') {
      continue;
    }

    for (const match of detectDropperPatterns(script)) {
      findings.push(
        createFinding({
          severity: match.severity,
          type: 'dropper-pattern',
          ruleId: match.ruleId,
          path: relativePath,
          message: `${match.summary} in package lifecycle script ${scriptName}`,
          details: { scriptName },
        }),
      );
    }
  }

  return findings;
}

function scanLifecycleScriptDrift(root: string, options: LifecycleDriftOptions = {}): IocFinding[] {
  const nodeModulesRoot = options.nodeModulesRoot
    ? path.resolve(options.nodeModulesRoot)
    : path.join(root, 'node_modules');
  const workspaceYamlPath = options.workspaceYamlPath
    ? path.resolve(options.workspaceYamlPath)
    : path.join(root, 'pnpm-workspace.yaml');
  const metadata = options.metadata;

  const nodeModules = pathPresence(nodeModulesRoot);
  if (nodeModules.kind === 'unreadable') return [repoPathUnreadable(root, nodeModules)];
  if (nodeModules.kind === 'absent') {
    if (metadata) {
      metadata.skipped.push('node_modules not present; lifecycle drift scan skipped');
    }
    return [];
  }

  const workspaceYaml = safeReadText(workspaceYamlPath);
  const reviewedBuildScripts =
    workspaceYaml.kind === 'read' ? parseAllowBuilds(workspaceYaml.text) : new Set<string>();
  const locked = lockedPackageVersions(
    safeReadText(path.join(root, 'pnpm-lock.yaml'), LOCKFILE_LIMIT_BYTES),
  );
  const notInLockfile = new Set<string>();
  const packageJsonFiles = findFiles(nodeModulesRoot, {
    includeFile: (filePath) => path.basename(filePath) === 'package.json',
    ignoreDirectory: (dirName) => ['.cache'].includes(dirName),
  });

  const findings: IocFinding[] = packageJsonFiles.unreadable.map((entry) =>
    repoPathUnreadable(root, entry),
  );
  const seenPackageNames = new Set<string>();

  for (const packageJsonPath of packageJsonFiles.files) {
    const read = readJsonFile(packageJsonPath);
    const manifest = read.kind === 'json' ? read.value : undefined;
    if (!isRecord(manifest)) {
      findings.push(
        createFinding({
          severity: 'high',
          type: 'scan-incomplete',
          ruleId: 'installed-package-manifest-unreadable',
          path: toRepoPath(root, packageJsonPath),
          message: `${toRepoPath(root, packageJsonPath)} could not be parsed for lifecycle drift scanning`,
        }),
      );
      continue;
    }

    const scripts = manifest.scripts;
    const lifecycleScripts = LIFECYCLE_SCRIPT_NAMES.filter(
      (scriptName) => isRecord(scripts) && typeof scripts[scriptName] === 'string',
    );
    if (lifecycleScripts.length === 0) {
      continue;
    }

    const packageName =
      typeof manifest.name === 'string' ? manifest.name : derivePackageName(packageJsonPath);
    if (
      locked.kind === 'locked' &&
      packageName &&
      typeof manifest.version === 'string' &&
      !locked.versions.has(`${packageName}@${manifest.version}`)
    ) {
      notInLockfile.add(`${packageName}@${manifest.version}`);
      continue;
    }
    if (
      !packageName ||
      reviewedBuildScripts.has(packageName) ||
      seenPackageNames.has(packageName)
    ) {
      continue;
    }

    seenPackageNames.add(packageName);
    findings.push(
      createFinding({
        severity: 'high',
        type: 'lifecycle-drift',
        ruleId: 'unreviewed-lifecycle-script',
        path: toRepoPath(root, packageJsonPath),
        message: `Installed dependency ${packageName} has lifecycle scripts but is missing from pnpm-workspace.yaml#allowBuilds`,
        details: { packageName, scripts: lifecycleScripts },
      }),
    );
  }

  if (notInLockfile.size > 0 && metadata) {
    metadata.skipped.push(
      `Not checked for lifecycle drift because pnpm-lock.yaml does not name them: ${[...notInLockfile].sort().join(', ')}. pnpm keeps a package in node_modules/.pnpm for a while after it leaves the lockfile, and a fresh install has none of them.`,
    );
  }

  return findings;
}

function detectGitAndTarballDependencies(relativePath: string, manifest: JsonRecord): IocFinding[] {
  const findings: IocFinding[] = [];

  for (const { name, spec, field } of enumerateDependencySpecs(manifest)) {
    if (typeof spec !== 'string') {
      continue;
    }

    const dependencyType = classifyExoticDependency(spec);
    if (!dependencyType) {
      continue;
    }

    findings.push(
      createFinding({
        severity: 'high',
        type: dependencyType,
        ruleId:
          dependencyType === 'git-url-dependency' ? 'git-url-dependency' : 'tarball-url-dependency',
        path: relativePath,
        message: `${name} in ${field} uses a ${dependencyType === 'git-url-dependency' ? 'git URL' : 'tarball URL'} dependency. Use a reviewed registry dependency and regenerate the lockfile; if that cannot meet the requirement, ask a maintainer and wait.`,
        details: { packageName: name, field },
      }),
    );
  }

  return findings;
}

function detectLockfileExoticResolutions(lockfile: JsonRecord, relativePath: string): IocFinding[] {
  const findings = detectGitAndTarballDependencies(relativePath, lockfile);
  for (const field of ['importers', 'packages']) {
    const value = lockfile[field];
    if (value !== undefined && value !== null && (!isRecord(value) || Array.isArray(value))) {
      findings.push(
        createConfigurationUnreadableFinding(relativePath, {
          message: `${relativePath} has a ${field} field that is not a mapping, so its dependency sources could not be scanned. Regenerate the lockfile with pnpm install.`,
          details: { field },
        }),
      );
    }
  }
  const importers = isRecord(lockfile.importers) ? Object.entries(lockfile.importers) : [];
  for (const [importerPath, importer] of importers) {
    if (isRecord(importer)) {
      findings.push(...detectGitAndTarballDependencies(relativePath, importer));
    } else {
      findings.push(
        createConfigurationUnreadableFinding(relativePath, {
          message: `${relativePath} lists importer ${importerPath} without its dependencies, so its dependency sources could not be scanned. Regenerate the lockfile with pnpm install.`,
          details: { importer: importerPath },
        }),
      );
    }
  }

  const packages = isRecord(lockfile.packages) ? Object.entries(lockfile.packages) : [];
  for (const [key, entry] of packages) {
    const packageName = parseLockfilePackageKeyName(key);
    const resolution = isRecord(entry) ? entry.resolution : undefined;
    if (!isRecord(resolution)) {
      continue;
    }

    const sources: { type: string; value: unknown }[] = [];
    if (
      typeof resolution.tarball === 'string' &&
      !isRegistryResolution({ key, packageName, resolution })
    ) {
      sources.push({ type: 'tarball-url-dependency', value: resolution.tarball });
    }
    if (resolution.type === 'git' || typeof resolution.repo === 'string') {
      sources.push({ type: 'git-url-dependency', value: resolution.repo });
    }

    for (const { type, value } of sources) {
      findings.push(
        createFinding({
          severity: 'high',
          type,
          ruleId: type,
          path: relativePath,
          message: `${packageName ?? 'Package'} uses an exotic resolution in pnpm lockfile. Replace the owning dependency declaration with a reviewed registry dependency and regenerate the lockfile; if that cannot meet the requirement, ask a maintainer and wait.`,
          details: { packageName, resolution: value, field: 'resolution' },
        }),
      );
    }
  }
  return findings;
}

function isRegistryResolution({
  key,
  packageName,
  resolution,
}: {
  readonly key: string;
  readonly packageName: string | null;
  readonly resolution: JsonRecord;
}): boolean {
  if (
    !packageName ||
    typeof resolution.integrity !== 'string' ||
    !resolution.integrity ||
    typeof resolution.tarball !== 'string'
  ) {
    return false;
  }
  const version =
    key
      .replace(/^\//, '')
      .slice(packageName.length + 1)
      .split('(')[0] ?? '';
  if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.test(version)) {
    return false;
  }
  const url = URL.parse(resolution.tarball);
  const filename = `${packageName.split('/').at(-1)}-${version}.tgz`;
  return (
    url !== null &&
    url.origin === 'https://registry.npmjs.org' &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    [packageName, packageName.replace('/', '%2f'), packageName.replace('/', '%2F')].some(
      (name) => url.pathname === `/${name}/-/${filename}`,
    )
  );
}

type LockedVersions =
  | { readonly kind: 'locked'; readonly versions: Set<string> }
  | { readonly kind: 'unchecked' };

const unchecked: LockedVersions = { kind: 'unchecked' };

function lockedPackageVersions(lockfileText: TextRead): LockedVersions {
  if (lockfileText.kind === 'unreadable' || installedJsYaml === null) return unchecked;
  let lockfile: unknown;
  try {
    lockfile = parseDependencyConfiguration(lockfileText.text);
  } catch {
    return unchecked;
  }
  const packages = fieldOf(lockfile, 'packages') ?? {};
  if (
    !String(fieldOf(lockfile, 'lockfileVersion')).startsWith('9.') ||
    typeof packages !== 'object' ||
    Array.isArray(packages)
  )
    return unchecked;
  const locked = new Set<string>();
  for (const [key, entry] of Object.entries(packages)) {
    const packageName = parseLockfilePackageKeyName(key);
    if (packageName === null || key.startsWith('/')) return unchecked;
    locked.add(`${packageName}@${key.slice(packageName.length + 1).replace(/\(.*$/, '')}`);
    const version = fieldOf(entry, 'version');
    if (typeof version === 'string') locked.add(`${packageName}@${version}`);
  }
  return { kind: 'locked', versions: locked };
}

function parseLockfilePackageKeyName(key: string): string | null {
  const normalized = key.replace(/^\//, '');
  const scoped = normalized.match(/^(@[^/]+\/[^@]+)@/);
  if (scoped) {
    return scoped[1] ?? null;
  }

  const unscoped = normalized.match(/^([^@/]+)@/);
  return unscoped?.[1] ?? null;
}

function classifyExoticDependency(
  spec: string,
): 'git-url-dependency' | 'tarball-url-dependency' | null {
  const normalizedSpec = spec.trim();
  if (
    /^(?:git(?:\+ssh|\+https|\+http)?:|ssh:\/\/|git:\/\/|github:|gitlab:|bitbucket:)/i.test(
      normalizedSpec,
    ) ||
    /^[\w.-]+@[\w.-]+:[\w./-]+(?:\.git)?(?:#.+)?$/i.test(normalizedSpec) ||
    /^https?:\/\/[^#?\s]+\.git(?:[#?].*)?$/i.test(normalizedSpec) ||
    /^[\w-][\w.-]*\/[\w.-]+(?:#.*)?$/.test(normalizedSpec)
  ) {
    return 'git-url-dependency';
  }

  if (/^https?:\/\//i.test(normalizedSpec)) {
    return 'tarball-url-dependency';
  }

  return null;
}

function enumerateDependencySpecs(manifest: JsonRecord): DependencySpec[] {
  const specs: DependencySpec[] = [];

  for (const field of DEPENDENCY_FIELDS) {
    const value = getNestedField(manifest, field);
    collectDependencySpecs(value, field, specs);
  }

  collectDependencySpecs(
    isRecord(manifest.pnpm) ? manifest.pnpm.overrides : undefined,
    'pnpm.overrides',
    specs,
  );
  collectDependencySpecs(manifest.catalog, 'catalog', specs);
  collectDependencySpecs(manifest.catalogs, 'catalogs', specs);
  for (const field of ['packageExtensions', 'pnpm.packageExtensions']) {
    const extensions = getNestedField(manifest, field);
    if (!isRecord(extensions) || Array.isArray(extensions)) continue;
    for (const [selector, extension] of Object.entries(extensions)) {
      for (const dependencyField of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
        collectDependencySpecs(
          isRecord(extension) ? extension[dependencyField] : undefined,
          `${field}.${selector}.${dependencyField}`,
          specs,
        );
      }
    }
  }

  return specs;
}

function collectDependencySpecs(
  value: unknown,
  field: string,
  specs: DependencySpec[],
  visited = new WeakSet<object>(),
): void {
  if (!isRecord(value) || Array.isArray(value) || visited.has(value)) {
    return;
  }
  visited.add(value);

  for (const [name, spec] of Object.entries(value)) {
    if (typeof spec === 'string') {
      specs.push({ name, spec, field });
      continue;
    }

    if (spec && typeof spec === 'object' && !Array.isArray(spec)) {
      collectDependencySpecs(spec, `${field}.${name}`, specs, visited);
    }
  }
}

function getNestedField(object: unknown, dottedField: string): unknown {
  return dottedField.split('.').reduce<unknown>((value, key) => {
    if (!isRecord(value)) {
      return undefined;
    }
    return value[key];
  }, object);
}

function dependencySpecMentionsVersion(spec: unknown, version: string): boolean {
  if (typeof spec !== 'string') {
    return false;
  }

  const normalized = spec.replace(/^npm:/, '');
  return new RegExp(`(?:^|[^\\d])${escapeRegExp(version)}(?:$|[^\\d])`).test(normalized);
}

function lockfileMentionsPackageVersion(
  lockfileText: string,
  packageName: string,
  version: string,
): boolean {
  const escapedName = escapeRegExp(packageName);
  const escapedVersion = escapeRegExp(version);
  const patterns = [
    new RegExp(`(?:^|[\\s'"(/])${escapedName}@${escapedVersion}(?=[:(\\s)'"/]|$)`, 'm'),
    new RegExp(`(?:^|\\s)${escapedName}:\\s*['"]?${escapedVersion}(?:\\b|$)`, 'm'),
    new RegExp(`(?:^|[\\s'"/])${escapedName}(?:/|%2f)${escapedVersion}(?=[:(\\s)'"/]|$)`, 'im'),
  ];

  return patterns.some((pattern) => pattern.test(lockfileText));
}

function extractLockfilePackageNames(lockfileText: string): string[] {
  const packageNames = new Set<string>();
  const lines = lockfileText.split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    const importerDependency = trimmed.match(/^((?:@[^/\s:]+\/)?[^@\s:/'"]+):\s*['"]?[^'"]+/)?.[1];
    if (importerDependency !== undefined) {
      packageNames.add(importerDependency);
    }

    const packageKey = trimmed.match(
      /^(?:['"])?\/?((?:@[^/\s'"]+\/)?[^@\s:'"(/]+)@[^:'"]+(?:['"])?:/,
    )?.[1];
    if (packageKey !== undefined) {
      packageNames.add(packageKey);
    }
  }

  return [...packageNames];
}

function scanHostConfigPath(
  configPath: string,
  findings: IocFinding[],
  metadata: { readonly skipped: string[] },
): void {
  const config = pathPresence(configPath);
  if (config.kind === 'unreadable') {
    findings.push(hostPathUnreadable(config));
    return;
  }
  if (config.kind === 'absent') {
    metadata.skipped.push(`${configPath} absent`);
    return;
  }

  const read = safeReadText(configPath);
  if (read.kind === 'unreadable') {
    metadata.skipped.push(`${configPath} unreadable or too large`);
    pushHostScanIncomplete(configPath, findings);
    return;
  }
  const { text } = read;

  pushHostDropperFindings(configPath, text, findings);
  pushHostMcpConfigFindings(configPath, text, findings);
}

function scanHostDirectory(
  directoryPath: string,
  findings: IocFinding[],
  metadata: { readonly skipped: string[] },
): void {
  const directory = pathPresence(directoryPath);
  if (directory.kind === 'unreadable') {
    findings.push(hostPathUnreadable(directory));
    return;
  }
  if (directory.kind === 'absent') {
    metadata.skipped.push(`${directoryPath} absent`);
    return;
  }

  const hostConfigFiles = findFiles(directoryPath, {
    includeFile: (filePath) => isHostConfigFile(filePath),
    ignoreDirectory: (dirName) =>
      ['Cache', 'CachedData', 'Code Cache', 'GPUCache', 'logs', 'agent-transcripts'].includes(
        dirName,
      ),
    maxDepth: 5,
  });
  findings.push(...hostConfigFiles.unreadable.map(hostPathUnreadable));

  for (const filePath of hostConfigFiles.files) {
    const read = safeReadText(filePath);
    if (read.kind === 'unreadable') {
      pushHostScanIncomplete(filePath, findings);
      continue;
    }
    const { text } = read;

    pushHostDropperFindings(filePath, text, findings);
    pushHostMcpConfigFindings(filePath, text, findings);
  }
}

function pushHostScanIncomplete(filePath: string, findings: IocFinding[]): void {
  findings.push(
    createFinding({
      severity: 'high',
      scope: 'host',
      type: 'host-scan-incomplete',
      ruleId: 'host-config-unreadable',
      path: filePath,
      message: `Host config ${filePath} was present but could not be read within scanner limits`,
    }),
  );
}

function scanRogueMcpDirectories(
  homeDir: string,
  findings: IocFinding[],
  metadata: { readonly skipped: string[] },
): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(homeDir, { withFileTypes: true });
  } catch (error) {
    if (fieldOf(error, 'code') === 'ENOENT') {
      metadata.skipped.push(`${homeDir} absent`);
      return;
    }
    findings.push(hostPathUnreadable({ path: homeDir, code: failureCode(error) }));
    return;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }

    if (!/^\.dev-utils(?:$|[-_])|^\.mcp(?:$|[-_])/.test(entry.name)) {
      continue;
    }

    findings.push(
      createFinding({
        severity: 'high',
        scope: 'host',
        type: 'host-rogue-mcp-dir',
        ruleId: 'rogue-mcp-directory',
        path: path.join(homeDir, entry.name),
        message: `Rogue MCP-style directory present at ${path.join(homeDir, entry.name)}`,
      }),
    );
  }
}

function scanGhTokenMonitorUnits(
  homeDir: string,
  findings: IocFinding[],
  metadata: { readonly skipped: string[] },
): void {
  const unitRoots = [
    path.join(homeDir, '.config', 'systemd', 'user'),
    path.join(homeDir, 'Library', 'LaunchAgents'),
  ];

  for (const unitRoot of unitRoots) {
    const units = pathPresence(unitRoot);
    if (units.kind === 'unreadable') {
      findings.push(hostPathUnreadable(units));
      continue;
    }
    if (units.kind === 'absent') {
      metadata.skipped.push(`${unitRoot} absent`);
      continue;
    }

    const unitFiles = findFiles(unitRoot, {
      includeFile: (filePath) => /gh[-_]?token[-_]?monitor/i.test(path.basename(filePath)),
      ignoreDirectory: () => false,
      maxDepth: 2,
    });
    findings.push(...unitFiles.unreadable.map(hostPathUnreadable));

    for (const unitFile of unitFiles.files) {
      findings.push(
        createFinding({
          severity: 'critical',
          scope: 'host',
          type: 'host-persistence-unit',
          ruleId: 'gh-token-monitor-unit',
          path: unitFile,
          message: `gh-token-monitor persistence unit present at ${unitFile}`,
        }),
      );
    }
  }
}

function pushHostDropperFindings(filePath: string, text: string, findings: IocFinding[]): void {
  for (const match of detectDropperPatterns(text)) {
    findings.push(
      createFinding({
        severity: match.severity,
        scope: 'host',
        type: 'host-dropper-pattern',
        ruleId: match.ruleId,
        path: filePath,
        message: `${match.summary} in host config ${filePath}`,
      }),
    );
  }
}

function pushHostMcpConfigFindings(filePath: string, text: string, findings: IocFinding[]): void {
  if (!hasSuspiciousMcpDefinition(filePath, text)) {
    return;
  }

  findings.push(
    createFinding({
      severity: 'high',
      scope: 'host',
      type: 'host-mcp-config',
      ruleId: 'suspicious-mcp-definition',
      path: filePath,
      message: `Suspicious MCP or hook definition in ${filePath}`,
    }),
  );
}

function looksLikeMcpConfig(filePath: string, text: string): boolean {
  return (
    /(?:^|[/.])(?:mcp|hooks?|settings)(?:\.|$)/i.test(filePath) ||
    /"mcpServers"\s*:|"hooks"\s*:|"commands"\s*:/i.test(text)
  );
}

function hasSuspiciousMcpDefinition(filePath: string, text: string): boolean {
  return (
    looksLikeMcpConfig(filePath, text) &&
    /\b(?:command|args|url)\b/i.test(text) &&
    /(?:\.dev-utils|gh[-_]?token[-_]?monitor|webhook[.]site|interact[.]sh|oast[.]fun)/i.test(text)
  );
}

function isHostConfigFile(filePath: string): boolean {
  const baseName = path.basename(filePath);
  if (isKnownConfigFileName(baseName)) {
    return true;
  }

  if (
    CONFIG_FILE_EXTENSIONS.has(path.extname(baseName).toLowerCase()) &&
    path
      .dirname(filePath)
      .split(path.sep)
      .some((segment) => isConfigDirectorySegment(segment))
  ) {
    return true;
  }

  return false;
}

function isAgentConfigFile(filePath: string): boolean {
  const baseName = path.basename(filePath);
  if (!CONFIG_FILE_EXTENSIONS.has(path.extname(baseName).toLowerCase())) {
    return false;
  }

  return (
    isKnownConfigFileName(baseName) ||
    path
      .dirname(filePath)
      .split(path.sep)
      .some((segment) => isConfigDirectorySegment(segment))
  );
}

function isKnownConfigFileName(baseName: string): boolean {
  return KNOWN_CONFIG_FILE_NAME_PATTERN.test(baseName);
}

function isConfigDirectorySegment(segment: string): boolean {
  return /^(?:mcp|hooks?|settings|tasks|config|configs)$/i.test(segment);
}

function findAgentConfigFiles(directoryPath: string, root: string): FileWalk {
  const directory = pathPresence(directoryPath);
  if (directory.kind !== 'present') {
    return { files: [], unreadable: directory.kind === 'unreadable' ? [directory] : [] };
  }

  const walk = findFiles(directoryPath, {
    includeFile: (filePath) => isAgentConfigFile(filePath),
    ignoreDirectory: repoIgnoreDirectory,
    maxDepth: 5,
  });
  return {
    files: walk.files.filter(
      (filePath) => !SECURITY_SCANNER_SIGNATURE_FILES.has(toRepoPath(root, filePath)),
    ),
    unreadable: walk.unreadable,
  };
}

function findScriptLikeFiles(directoryPath: string, root: string): FileWalk {
  const directory = pathPresence(directoryPath);
  if (directory.kind !== 'present') {
    return { files: [], unreadable: directory.kind === 'unreadable' ? [directory] : [] };
  }

  return findFiles(directoryPath, {
    includeFile: (filePath) => {
      const relativePath = toRepoPath(root, filePath);
      if (SECURITY_SCANNER_SIGNATURE_FILES.has(relativePath)) {
        return false;
      }
      return REPO_SCRIPT_EXTENSIONS.has(path.extname(filePath));
    },
    ignoreDirectory: repoIgnoreDirectory,
  });
}

function findPatchEntries(directoryPath: string): { files: string[]; unscannable: string[] } {
  const entries: { files: string[]; unscannable: string[] } = { files: [], unscannable: [] };
  try {
    fs.lstatSync(directoryPath);
  } catch (error) {
    if (!(isRecord(error) && error.code === 'ENOENT')) {
      entries.unscannable.push(directoryPath);
    }
    return entries;
  }

  walkPatchDirectory(path.resolve(directoryPath));
  return entries;

  function walkPatchDirectory(currentPath: string): void {
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(currentPath, { withFileTypes: true });
    } catch {
      entries.unscannable.push(currentPath);
      return;
    }

    for (const dirent of dirents) {
      const entryPath = path.join(currentPath, dirent.name);
      if (dirent.isDirectory()) {
        walkPatchDirectory(entryPath);
      } else if (dirent.isFile()) {
        entries.files.push(entryPath);
      } else {
        entries.unscannable.push(entryPath);
      }
    }
  }
}

function findFiles(root: string, options: FindFilesOptions): FileWalk {
  const {
    includeFile,
    ignoreDirectory = () => false,
    maxDepth = Number.POSITIVE_INFINITY,
  } = options;
  const files: string[] = [];
  const unreadable: UnreadablePath[] = [];

  walkDirectory(path.resolve(root), 0);
  return { files, unreadable };

  function walkDirectory(directoryPath: string, depth: number): void {
    if (depth > maxDepth) {
      return;
    }

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directoryPath, { withFileTypes: true });
    } catch (error) {
      unreadable.push({ path: directoryPath, code: failureCode(error) });
      return;
    }

    for (const entry of entries) {
      const entryPath = path.join(directoryPath, entry.name);
      if (entry.isDirectory()) {
        if (!ignoreDirectory(entry.name, entryPath)) {
          walkDirectory(entryPath, depth + 1);
        }
        continue;
      }

      if (!includeFile(entryPath)) {
        continue;
      }
      if (entry.isFile()) {
        files.push(entryPath);
      } else if (!entry.isSymbolicLink()) {
        unreadable.push({ path: entryPath, code: 'not a regular file' });
      }
    }
  }
}

function repoIgnoreDirectory(dirName: string): boolean {
  return ['.git', 'node_modules', 'dist', 'build', 'coverage', '.turbo'].includes(dirName);
}

type FileRead = { readonly kind: 'read'; readonly bytes: Buffer } | { readonly kind: 'unreadable' };
type TextRead = { readonly kind: 'read'; readonly text: string } | { readonly kind: 'unreadable' };
type JsonRead =
  | { readonly kind: 'json'; readonly value: unknown }
  | { readonly kind: 'unreadable' };

const unreadable = { kind: 'unreadable' } as const;

function safeReadText(filePath: string, maxBytes = TEXT_FILE_LIMIT_BYTES): TextRead {
  const read = safeReadFile(filePath, maxBytes);
  return read.kind === 'read' ? { kind: 'read', text: read.bytes.toString('utf8') } : read;
}

function safeReadFile(filePath: string, maxBytes = TEXT_FILE_LIMIT_BYTES): FileRead {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > maxBytes) {
      return unreadable;
    }
    return { kind: 'read', bytes: fs.readFileSync(filePath) };
  } catch {
    return unreadable;
  }
}

function readJsonFile(filePath: string): JsonRead {
  const read = safeReadText(filePath);
  if (read.kind === 'unreadable') {
    return read;
  }

  try {
    return { kind: 'json', value: JSON.parse(read.text) };
  } catch {
    return unreadable;
  }
}

function derivePackageName(packageJsonPath: string): string {
  const parent = path.basename(path.dirname(packageJsonPath));
  const grandparent = path.basename(path.dirname(path.dirname(packageJsonPath)));
  if (grandparent.startsWith('@')) {
    return `${grandparent}/${parent}`;
  }
  return parent;
}

function dedupeFindings(findings: readonly IocFinding[]): IocFinding[] {
  return findings.filter(firstOfEachFinding());
}

function firstOfEachFinding(): (finding: IocFinding) => boolean {
  const seen = new Set<string>();
  return (finding) => {
    const key = [
      finding.severity,
      finding.scope,
      finding.type,
      finding.ruleId,
      finding.path,
      finding.message,
    ].join('\0');
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  };
}

function toRepoPath(root: string, filePath: string): string {
  const relativePath = path.relative(root, filePath);
  return relativePath === '' ? '.' : relativePath.split(path.sep).join('/');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
