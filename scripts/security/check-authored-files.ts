import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { basename, dirname, extname, join, posix, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Schema } from 'effect';
import { ParseError, parseTOML } from 'toml-eslint-parser';
import ts from 'typescript';
import {
  CST,
  Composer,
  type Document,
  isAlias,
  isMap,
  isScalar,
  isSeq,
  LineCounter,
  Parser,
  type Scalar,
} from 'yaml';
import { ModulesError, modulesPath, ownershipFailures, readModules } from '../ci/modules.ts';
import { checkInternalReferences } from './internal-references.ts';
import {
  type AuthoredFileClassification,
  classifyAuthoredFilePath,
  matchesRepositoryRoot,
} from './authored-file-classification.ts';
import {
  type LexedComment,
  type LexedScan,
  lineStarts,
  locate,
  scanAnyHashComments,
  scanDotenvComments,
  scanIniComments,
  scanLineStartHashComments,
  scanShellComments,
} from './hash-comment-scanners.ts';
import { scanCComments } from './c-comment-scanner.ts';
import { scanCssComments } from './css-comment-scanner.ts';
import { scanTlaComments } from './tla-comment-scanner.ts';
import { findPersonalEmailAddresses } from './personal-email-addresses.ts';
import {
  decodeUtf8,
  encodingCompliantPath,
  readTrackedFile,
  type TrackedText,
  unreadableTrackedFile,
} from './tracked-text.ts';

type JsonRecord = { readonly [key: string]: unknown };

export type AuthoredFileFinding = {
  readonly file: string;
  readonly line?: number;
  readonly message: string;
  readonly compliantPath: string;
  readonly notText?: true;
  readonly suppressionDirective?: string;
  readonly suppressionOnly?: boolean;
};

type CommentSpan = {
  readonly start: number;
  readonly end: number;
  readonly finding: AuthoredFileFinding;
};

type FindingSpan = { readonly start: number; readonly finding: AuthoredFileFinding };

type FormatScan =
  | { readonly findings: AuthoredFileFinding[]; readonly parsedSpans?: undefined }
  | { readonly parsedSpans: CommentSpan[]; readonly findings?: undefined };

type ParseDiagnostic = {
  readonly start: number;
  readonly messageText: string | ts.DiagnosticMessageChain;
};

const strings = Schema.Array(Schema.String);
const markdownPlacementSchema = Schema.Struct({
  extensions: strings,
  allowedFiles: strings,
  allowedRoots: strings,
  packageReadmeName: Schema.String,
});

export type MarkdownPlacementPolicy = typeof markdownPlacementSchema.Type;

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === 'object' && value !== null;

const isDiagnosticMessageChain = (value: unknown): value is ts.DiagnosticMessageChain =>
  isRecord(value) &&
  typeof value.messageText === 'string' &&
  typeof value.category === 'number' &&
  typeof value.code === 'number' &&
  (value.next === undefined ||
    (Array.isArray(value.next) && value.next.every(isDiagnosticMessageChain)));

const isParseDiagnostic = (value: unknown): value is ParseDiagnostic =>
  isRecord(value) &&
  typeof value.start === 'number' &&
  (typeof value.messageText === 'string' || isDiagnosticMessageChain(value.messageText));

const { markdownPlacement } = Schema.decodeUnknownSync(
  Schema.Struct({ markdownPlacement: markdownPlacementSchema }),
)(JSON.parse(readFileSync(new URL('./authored-files.json', import.meta.url), 'utf8')));

const scriptPath = fileURLToPath(import.meta.url);
const maximumJsonlBytes = 1024 * 1024;
const maximumJsonlLineBytes = 128 * 1024;
const maximumJsonlRecords = 100_000;
const maximumJsonlDiagnostics = 20;

export function classifyAuthoredFile(file: string): AuthoredFileClassification {
  if (
    file.startsWith('/') ||
    file.includes('\\') ||
    file.split('/').some((part) => !part || part === '.' || part === '..')
  ) {
    throw new Error(
      `${file}: expected a repository-relative Git path. Pass the path as git ls-files prints it.`,
    );
  }
  return classifyAuthoredFilePath(file);
}

const leadingSuppressionDirectives = [
  /^\s*((?:eslint|oxlint)-disable(?:-next-line|-line)?)(?:\s|$)/u,
  /^[\s*]*(biome[-_]ignore)(?:-all|-start|-end)?(?:\s|$)/iu,
  /^\s*(prettier-ignore)(?:-start|-end)?(?:\s|$)/u,
  /^\s*(c8 ignore|istanbul ignore)(?:\s|$)/u,
  /^\s*(shellcheck disable)=/u,
  /^\s*(yamllint disable)(?:-line|-file)?(?:\s|$)/u,
];
const gitleaksAllowDirective = ['gitleaks', 'allow'].join(':');
const gitleaksAllowMarker = new RegExp(gitleaksAllowDirective, 'gu');
const inlineSuppressionDirectives = [
  new RegExp(`(${gitleaksAllowDirective})`, 'u'),
  /#\s*(noqa)\b/iu,
];
const shebangCompliantPath =
  'move the interpreter directive to byte zero of a JS or TS file, or remove it';
const syntaxCompliantPath = 'fix the syntax so the parser can prove zero comments';
const commentCompliantPath =
  'remove the comment or suppression; preserve required reasoning in names, types, tests, or policy documents';
const gitleaksAllowCompliantPath =
  'remove the gitleaks allow marker; list a synthetic fixture in scripts/security/secret-path-policy.json instead';
const jsonlLimitCompliantPath =
  'split the JSONL data so each file and record stays within the scan limits';
const typeScriptLineCommentDirective =
  /^\/?\s*@(?:(ts-expect-error|ts-ignore)|(ts-nocheck)(?=[\s:]|$))/u;
const typeScriptBlockCommentDirective = /^[/*]*\s*@(ts-expect-error|ts-ignore)/u;

function suppressionDirectiveInComment(commentText: string): string | undefined {
  const hashComment = commentText.startsWith('#') || commentText.startsWith(';');
  const lineComment = hashComment || commentText.startsWith('//');
  const body = hashComment
    ? commentText.slice(1)
    : lineComment
      ? commentText.slice(2)
      : commentText.slice(2, -2);
  const typeScript = (
    lineComment ? typeScriptLineCommentDirective : typeScriptBlockCommentDirective
  ).exec(body);
  if (typeScript) return `@${typeScript[1] ?? typeScript[2]}`;
  const inlineDirectiveText = hashComment ? commentText : body;
  const grammars: (readonly [RegExp, string])[] = [
    ...leadingSuppressionDirectives.map((grammar) => [grammar, body] as const),
    ...inlineSuppressionDirectives.map((grammar) => [grammar, inlineDirectiveText] as const),
  ];
  for (const [grammar, text] of grammars) {
    const match = grammar.exec(text);
    if (match) return (match[1] ?? '').toLowerCase().replace('_', '-');
  }
  return undefined;
}

function commentFinding({
  file,
  line,
  column,
  commentText,
}: {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly commentText: string;
}): AuthoredFileFinding {
  const suppressionDirective = suppressionDirectiveInComment(commentText);
  return {
    file,
    line,
    message: `${file}:${line}:${column}: ${commentCompliantPath}.`,
    compliantPath: commentCompliantPath,
    ...(suppressionDirective ? { suppressionDirective } : {}),
  };
}

function gitleaksAllowMarkerSpans({
  file,
  source,
  coveringComments,
}: {
  readonly file: string;
  readonly source: string;
  readonly coveringComments: readonly CommentSpan[];
}): FindingSpan[] {
  const spans: FindingSpan[] = [];
  let nextCoveringComment = 0;
  let line = 1;
  let lineStart = 0;
  let newlinesCountedTo = 0;
  for (const match of source.matchAll(gitleaksAllowMarker)) {
    const offset = match.index;
    let coveringComment = coveringComments[nextCoveringComment];
    while (coveringComment !== undefined && coveringComment.end <= offset) {
      nextCoveringComment += 1;
      coveringComment = coveringComments[nextCoveringComment];
    }
    if (coveringComment !== undefined && coveringComment.start <= offset) continue;
    for (; newlinesCountedTo < offset; newlinesCountedTo += 1) {
      if (source.charCodeAt(newlinesCountedTo) === 10) {
        line += 1;
        lineStart = newlinesCountedTo + 1;
      }
    }
    spans.push({
      start: offset,
      finding: {
        file,
        line,
        message: `${file}:${line}:${offset - lineStart + 1}: ${gitleaksAllowCompliantPath}.`,
        compliantPath: gitleaksAllowCompliantPath,
        suppressionDirective: gitleaksAllowDirective,
        suppressionOnly: true,
      },
    });
  }
  return spans;
}

function withGitleaksAllowMarkers({
  file,
  source,
  scanned,
}: {
  readonly file: string;
  readonly source: string;
  readonly scanned: FormatScan;
}): AuthoredFileFinding[] {
  if (scanned.findings) {
    const markers = gitleaksAllowMarkerSpans({ file, source, coveringComments: [] });
    return [...scanned.findings, ...markers.map((marker) => marker.finding)];
  }
  const parsedSpans = [...scanned.parsedSpans].sort((left, right) => left.start - right.start);
  const markers = gitleaksAllowMarkerSpans({
    file,
    source,
    coveringComments: parsedSpans.filter(
      (span) => span.finding.suppressionDirective === gitleaksAllowDirective,
    ),
  });
  return [...parsedSpans, ...markers]
    .sort((left, right) => left.start - right.start)
    .map((span) => span.finding);
}

function syntaxFinding({
  file,
  line,
  reason,
}: {
  readonly file: string;
  readonly line?: number | undefined;
  readonly reason: string;
}): AuthoredFileFinding {
  return {
    file,
    message: `${file}: cannot prove zero comments for invalid syntax: ${reason}. Fix: ${syntaxCompliantPath}.`,
    compliantPath: syntaxCompliantPath,
    ...(line === undefined ? {} : { line }),
  };
}

function yamlCommentTokens(tokens: readonly CST.Token[]): { offset: number; source: string }[] {
  const comments: { offset: number; source: string }[] = [];
  const pending: unknown[] = [tokens];
  while (pending.length) {
    const token = pending.pop();
    if (Array.isArray(token)) {
      const children: readonly unknown[] = token;
      for (const child of children) pending.push(child);
    } else if (isRecord(token)) {
      if (token.type === 'comment') {
        const { offset, source } = token;
        if (typeof offset !== 'number' || typeof source !== 'string') {
          throw new Error(
            'yaml returned a comment token without a numeric offset and string source; update the YAML comment scan for this yaml version.',
          );
        }
        comments.push({ offset, source });
      } else for (const child of Object.values(token)) pending.push(child);
    }
  }
  return comments;
}

function yamlScalarSourceOffsets({
  value,
  token,
  end,
}: {
  readonly value: string;
  readonly token: CST.BlockScalar | CST.FlowScalar;
  readonly end: number;
}): number[] {
  const single = token.type === 'single-quoted-scalar';
  const double = token.type === 'double-quoted-scalar';
  const source = single || double ? token.source.slice(1, -1) : token.source;
  const start =
    token.type === 'block-scalar' ? end - source.length : token.offset + Number(single || double);
  const units = single
    ? /''|\S/gu
    : double
      ? /\\(?:x..|u....|U........|\r?\n|[\s\S])|\S/gu
      : /\S+/gu;
  const offsets: number[] = [];
  let previousEnd = start;
  for (const match of source.matchAll(units)) {
    const unit = match[0];
    const decoded =
      double && unit.startsWith('\\')
        ? CST.resolveAsScalar({ ...token, source: '"' + unit + '"' }).value
        : single && unit === "''"
          ? "'"
          : unit;
    for (let index = 0; index < decoded.length; index += 1) {
      if (/\s/u.test(decoded.charAt(index))) continue;
      while (/\s/u.test(value.charAt(offsets.length))) offsets.push(previousEnd);
      offsets.push(start + match.index + index);
    }
    previousEnd = start + match.index + unit.length;
  }
  while (offsets.length < value.length) offsets.push(previousEnd);
  return offsets;
}

function workflowShellFindings({
  document,
  file,
  lineCounter,
}: {
  readonly document: Document.Parsed;
  readonly file: string;
  readonly lineCounter: LineCounter;
}): CommentSpan[] {
  const resolveNode = (node: unknown): unknown => (isAlias(node) ? node.resolve(document) : node);
  const at = (node: unknown, ...keys: string[]): unknown => {
    let value = resolveNode(node);
    for (const key of keys) {
      if (!isMap(value)) return undefined;
      value = resolveNode(value.get(key, true));
    }
    return value;
  };
  const jobs = at(document.contents, 'jobs');
  if (!isMap(jobs)) return [];
  const workflowShell = at(document.contents, 'defaults', 'run', 'shell');
  const scanned = new Set<Scalar>();
  const findings: CommentSpan[] = [];
  for (const { value: job } of jobs.items) {
    const steps = at(job, 'steps');
    if (!isSeq(steps)) continue;
    const jobShell = at(job, 'defaults', 'run', 'shell') ?? workflowShell;
    for (const step of steps.items) {
      const shell = at(step, 'shell') ?? jobShell;
      const interpreter = isScalar(shell) ? shell.value : (shell ?? 'bash');
      if (typeof interpreter !== 'string' || !/^(?:\S*\/)?(?:ba)?sh(?:\s|$)/u.test(interpreter))
        continue;
      const run = at(step, 'run');
      if (!isScalar(run) || typeof run.value !== 'string' || !run.range || scanned.has(run))
        continue;
      const token = run.srcToken;
      if (!CST.isScalar(token)) continue;
      scanned.add(run);
      const scan = scanShellComments(run.value);
      if (scan.comments?.length === 0) continue;
      const offsets = yamlScalarSourceOffsets({ value: run.value, token, end: run.range[1] });
      if (scan.syntaxError) {
        const { line, column, reason } = scan.syntaxError;
        const offset = offsets[(lineStarts(run.value)[line - 1] ?? 0) + column - 1] ?? run.range[1];
        findings.push({
          start: offset,
          end: offset,
          finding: syntaxFinding({ file, line: lineCounter.linePos(offset).line, reason }),
        });
      } else {
        for (const comment of scan.comments) {
          const start = offsets[comment.start] ?? token.offset;
          const { line, col } = lineCounter.linePos(start);
          findings.push({
            start,
            end: (offsets[comment.end - 1] ?? start) + 1,
            finding: commentFinding({ file, line, column: col, commentText: comment.text }),
          });
        }
      }
    }
  }
  return findings;
}

function scanYamlFindings({
  file,
  source,
}: {
  readonly file: string;
  readonly source: string;
}): FormatScan {
  const lineCounter = new LineCounter();
  let tokens: CST.Token[];
  let documents: Document.Parsed[];
  const workflow = /^\.github\/workflows\/[^/]+\.ya?ml$/u.test(file);
  try {
    tokens = [
      ...new Parser((offset) => {
        lineCounter.addNewLine(offset);
      }).parse(source),
    ];
    documents = [
      ...new Composer({ keepSourceTokens: workflow }).compose(tokens, true, source.length),
    ];
  } catch (error) {
    if (error instanceof RangeError)
      return {
        findings: [syntaxFinding({ file, reason: `the YAML parser stopped: ${error.message}` })],
      };
    throw error;
  }
  const errors = documents.flatMap((document) => document.errors);
  if (errors.length) {
    return {
      findings: errors.map((error) =>
        syntaxFinding({
          file,
          line: lineCounter.linePos(error.pos[0]).line,
          reason: error.message,
        }),
      ),
    };
  }
  const comments = yamlCommentTokens(tokens)
    .sort((left, right) => left.offset - right.offset)
    .map((comment) => {
      const { line, col } = lineCounter.linePos(comment.offset);
      return {
        start: comment.offset,
        end: comment.offset + comment.source.length,
        finding: commentFinding({ file, line, column: col, commentText: comment.source }),
      };
    });
  const shellComments = workflow
    ? documents.flatMap((document) => workflowShellFindings({ document, file, lineCounter }))
    : [];
  return { parsedSpans: [...comments, ...shellComments] };
}

function scanTomlFindings({
  file,
  source,
}: {
  readonly file: string;
  readonly source: string;
}): FormatScan {
  let program: ReturnType<typeof parseTOML>;
  try {
    program = parseTOML(source.replace(/^\uFEFF/u, ' '), { tomlVersion: '1.0.0' });
  } catch (error) {
    if (error instanceof ParseError)
      return {
        findings: [syntaxFinding({ file, line: error.lineNumber, reason: error.message })],
      };
    if (error instanceof RangeError)
      return {
        findings: [syntaxFinding({ file, reason: `the TOML parser stopped: ${error.message}` })],
      };
    throw error;
  }
  const comments = program.comments.map((comment) => ({
    start: comment.range[0],
    end: comment.range[1],
    finding: commentFinding({
      file,
      line: comment.loc.start.line,
      column: comment.loc.start.column + 1,
      commentText: source.slice(comment.range[0], comment.range[1]),
    }),
  }));
  return { parsedSpans: comments };
}

function xmlForbiddenCharacterAt(source: string): number {
  for (let index = 0; index < source.length; index += 1) {
    const code = source.charCodeAt(index);
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code >= 0xfffe)
      return index;
  }
  return -1;
}

const strictXmlDeclaration =
  /^<\?xml version=(["'])1\.[0-9]+\1(?: encoding=(["'])utf-8\2)?(?: standalone=(["'])(?:yes|no)\3)? ?\?>$/iu;

function scanXmlComments(source: string): LexedScan {
  const starts = lineStarts(source);
  const comments: LexedComment[] = [];
  const syntaxError = (offset: number, reason: string): LexedScan => ({
    syntaxError: { ...locate(starts, offset), reason },
  });
  const forbidden = xmlForbiddenCharacterAt(source);
  if (forbidden !== -1)
    return syntaxError(forbidden, 'the file holds a control character that XML 1.0 forbids');
  const documentStart = source.charCodeAt(0) === 0xfeff ? 1 : 0;
  const firstMarkup = source.slice(documentStart).search(/\S/u) + documentStart;
  if (source.charAt(firstMarkup) !== '<')
    return syntaxError(
      firstMarkup,
      'the file does not start with <, so it may be XML in an encoding that this scanner cannot read',
    );
  const skipPast = (open: number, opener: string, closer: string, name: string) => {
    const close = source.indexOf(closer, open + opener.length);
    return close === -1
      ? syntaxError(open, `${name} is not closed with ${closer}`)
      : close + closer.length;
  };
  let index = source.indexOf('<');
  while (index !== -1) {
    let next: number | LexedScan;
    if (source.startsWith('<!--', index)) {
      next = skipPast(index, '<!--', '-->', 'an XML comment');
      if (typeof next === 'number')
        comments.push({
          start: index,
          end: next,
          ...locate(starts, index),
          text: source.slice(index, next),
        });
    } else if (source.startsWith('<![CDATA[', index)) {
      next = skipPast(index, '<![CDATA[', ']]>', 'a CDATA section');
    } else if (
      source.startsWith('<?', index) &&
      (index + 2 >= source.length || xmlNameStops.has(source.charAt(index + 2)))
    ) {
      next = syntaxError(index, 'a processing instruction has no target name');
    } else if (source.startsWith('<?', index)) {
      next = skipPast(index, '<?', '?>', 'a processing instruction');
      if (
        typeof next === 'number' &&
        /^<\?xml(?:[ \t\r\n?]|$)/iu.test(source.slice(index, index + 6)) &&
        (index !== documentStart || !strictXmlDeclaration.test(source.slice(index, next)))
      )
        next = syntaxError(
          index,
          'an XML declaration must open the file and name only version 1.x, UTF-8 and standalone, so no other encoding can hide a comment',
        );
    } else if (source.startsWith('<!', index)) {
      next = syntaxError(
        index,
        'a DOCTYPE or other markup declaration can hold comments that this scanner does not read',
      );
    } else {
      next = skipXmlTag(source, index, syntaxError);
    }
    if (typeof next !== 'number') return next;
    index = source.indexOf('<', next);
  }
  return { comments };
}

const xmlNameStops = new Set([' ', '\t', '\n', '\r', '/', '>', '<', '=', '"', "'", '!', '?']);
const xmlSpaces = new Set([' ', '\t', '\n', '\r']);

function skipXmlTag(
  source: string,
  open: number,
  syntaxError: (offset: number, reason: string) => LexedScan,
): number | LexedScan {
  const readWhile = (from: number, keep: (character: string) => boolean): number => {
    let cursor = from;
    while (cursor < source.length && keep(source.charAt(cursor))) cursor += 1;
    return cursor;
  };
  const readName = (from: number) => readWhile(from, (character) => !xmlNameStops.has(character));
  const skipSpace = (from: number) => readWhile(from, (character) => xmlSpaces.has(character));
  const nameStart = source.charAt(open + 1) === '/' ? open + 2 : open + 1;
  let cursor = readName(nameStart);
  if (cursor === nameStart) return syntaxError(open, 'a tag has no name');
  for (;;) {
    const next = skipSpace(cursor);
    if (next >= source.length) return syntaxError(open, 'a tag is not closed with >');
    if (source.charAt(next) === '>') return next + 1;
    if (source.startsWith('/>', next)) return next + 2;
    if (next === cursor)
      return syntaxError(next, 'a tag name or attribute is not followed by space, > or />');
    const nameEnd = readName(next);
    if (nameEnd === next)
      return syntaxError(next, 'a tag holds a character where an attribute name belongs');
    const equals = skipSpace(nameEnd);
    if (source.charAt(equals) !== '=')
      return syntaxError(equals, 'an attribute name is not followed by =');
    const valueStart = skipSpace(equals + 1);
    const quote = source.charAt(valueStart);
    if (quote !== '"' && quote !== "'")
      return syntaxError(valueStart, 'an attribute value is not in quotes');
    const valueEnd = readWhile(
      valueStart + 1,
      (character) => character !== quote && character !== '<',
    );
    if (source.charAt(valueEnd) !== quote)
      return syntaxError(
        valueStart,
        'an attribute value is not closed, or holds <, which XML forbids',
      );
    cursor = valueEnd + 1;
  }
}

const lexedCommentScanners: Readonly<Record<string, (source: string) => LexedScan>> = {
  shell: scanShellComments,
  'hash-line': scanLineStartHashComments,
  'hash-anywhere': scanAnyHashComments,
  ini: scanIniComments,
  dotenv: scanDotenvComments,
  tla: scanTlaComments,
  c: scanCComments,
  css: scanCssComments,
  xml: scanXmlComments,
};

function scanLexedCommentFindings({
  file,
  scanned,
}: {
  readonly file: string;
  readonly scanned: LexedScan;
}): FormatScan {
  if (scanned.syntaxError)
    return {
      findings: [
        syntaxFinding({ file, line: scanned.syntaxError.line, reason: scanned.syntaxError.reason }),
      ],
    };
  return {
    parsedSpans: scanned.comments.map((comment) => ({
      start: comment.start,
      end: comment.end,
      finding: commentFinding({
        file,
        line: comment.line,
        column: comment.column,
        commentText: comment.text,
      }),
    })),
  };
}

export function scanAuthoredFileFindings({
  file,
  source,
  classification = classifyAuthoredFile(file),
}: {
  readonly file: string;
  readonly source: string;
  readonly classification?: AuthoredFileClassification;
}): AuthoredFileFinding[] {
  return withGitleaksAllowMarkers({
    file,
    source,
    scanned: scanFormatFindings({ file, source, classification }),
  });
}

function parseDiagnostics(sourceFile: ts.SourceFile): readonly ParseDiagnostic[] {
  const diagnostics: unknown =
    'parseDiagnostics' in sourceFile ? sourceFile.parseDiagnostics : undefined;
  if (!Array.isArray(diagnostics)) {
    throw new Error(
      'typescript no longer exposes parse diagnostics on a source file; update the authored-file syntax check for this typescript version.',
    );
  }
  const entries: readonly unknown[] = diagnostics;
  if (!entries.every(isParseDiagnostic)) {
    throw new Error(
      'typescript returned a parse diagnostic without a numeric start and message; update the authored-file syntax check for this typescript version.',
    );
  }
  return entries;
}

function unsupportedFormatFinding({
  file,
  classification,
}: {
  readonly file: string;
  readonly classification: AuthoredFileClassification;
}): AuthoredFileFinding {
  const format = classification.format ?? classification.category;
  return {
    file,
    message: `${file}: no safe comment/suppression parser for ${format}; add a ${format} format-aware parser in check-authored-files.ts and its contract tests before this file can enter the checked scope.`,
    compliantPath: `add a ${format} format-aware parser in check-authored-files.ts and its contract tests before this file can enter the checked scope`,
  };
}

function scanFormatFindings({
  file,
  source,
  classification,
}: {
  readonly file: string;
  readonly source: string;
  readonly classification: AuthoredFileClassification;
}): FormatScan {
  if (!classification.scanner || classification.scanner === 'unsupported')
    return { findings: [unsupportedFormatFinding({ file, classification })] };
  const nul = /\0/u.exec(source);
  if (nul) {
    const { line, column } = locate(lineStarts(source), nul.index);
    return {
      findings: [
        {
          file,
          line,
          message: `${file}:${line}:${column}: cannot prove zero comments in a file that holds a NUL character, as UTF-16 text read as UTF-8 does. Fix: ${encodingCompliantPath}.`,
          compliantPath: encodingCompliantPath,
          notText: true,
        },
      ],
    };
  }
  if (classification.scanner === 'jsonl') {
    const sourceBytes = Buffer.byteLength(source, 'utf8');
    if (sourceBytes > maximumJsonlBytes) {
      return {
        findings: [
          {
            file,
            message: `${file}: JSONL exceeds the ${maximumJsonlBytes}-byte authored-file scan limit (${sourceBytes} bytes). Fix: ${jsonlLimitCompliantPath}.`,
            compliantPath: jsonlLimitCompliantPath,
          },
        ],
      };
    }
    const findings: AuthoredFileFinding[] = [];
    let invalidRecords = 0;
    let recordCount = 0;
    let lineNumber = 1;
    let lineStart = 0;
    const report = (finding: AuthoredFileFinding): void => {
      invalidRecords += 1;
      if (findings.length < maximumJsonlDiagnostics) findings.push(finding);
    };
    const scanLine = (lineEnd: number): boolean => {
      recordCount += 1;
      if (recordCount > maximumJsonlRecords) {
        report({
          file,
          message: `${file}: JSONL exceeds the ${maximumJsonlRecords}-record scan limit. Fix: ${jsonlLimitCompliantPath}.`,
          compliantPath: jsonlLimitCompliantPath,
        });
        return false;
      }
      const contentEnd =
        lineEnd > lineStart && source.charCodeAt(lineEnd - 1) === 13 ? lineEnd - 1 : lineEnd;
      const line = source.slice(lineStart, contentEnd);
      const lineBytes = Buffer.byteLength(line, 'utf8');
      if (lineBytes > maximumJsonlLineBytes) {
        report({
          file,
          line: lineNumber,
          message: `${file}:${lineNumber}: JSONL record exceeds the ${maximumJsonlLineBytes}-byte scan limit (${lineBytes} bytes). Fix: ${jsonlLimitCompliantPath}.`,
          compliantPath: jsonlLimitCompliantPath,
        });
        return true;
      }
      try {
        JSON.parse(line);
      } catch (cause) {
        report({
          file,
          line: lineNumber,
          message: `${file}:${lineNumber}: cannot prove zero comments for invalid JSONL syntax: ${cause instanceof Error ? cause.message : String(cause)}. Fix: ${syntaxCompliantPath}.`,
          compliantPath: syntaxCompliantPath,
        });
      }
      return true;
    };
    if (source.length === 0) {
      report({
        file,
        line: 1,
        message: `${file}:1: cannot prove zero comments for an empty JSONL record. Fix: ${syntaxCompliantPath}.`,
        compliantPath: syntaxCompliantPath,
      });
    } else {
      for (let index = 0; index < source.length; index += 1) {
        if (source.charCodeAt(index) !== 10) continue;
        if (!scanLine(index)) break;
        lineStart = index + 1;
        lineNumber += 1;
      }
      if (recordCount <= maximumJsonlRecords && lineStart < source.length) scanLine(source.length);
    }
    if (invalidRecords > findings.length) {
      findings.push({
        file,
        message: `${file}: ${invalidRecords - findings.length} additional JSONL diagnostics omitted. Fix: ${syntaxCompliantPath}.`,
        compliantPath: syntaxCompliantPath,
      });
    }
    return { findings };
  }
  const lexedScanner = Object.hasOwn(lexedCommentScanners, classification.scanner)
    ? lexedCommentScanners[classification.scanner]
    : undefined;
  if (lexedScanner) return scanLexedCommentFindings({ file, scanned: lexedScanner(source) });
  if (classification.scanner === 'yaml') return scanYamlFindings({ file, source });
  if (classification.scanner === 'toml') return scanTomlFindings({ file, source });
  const parsed =
    classification.scanner === 'json'
      ? ts.parseJsonText(file, source)
      : ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const findings = parseDiagnostics(parsed).map((diagnostic) =>
    syntaxFinding({
      file,
      line: parsed.getLineAndCharacterOfPosition(diagnostic.start).line + 1,
      reason: ts.flattenDiagnosticMessageText(diagnostic.messageText, ' '),
    }),
  );
  if (findings.length) return { findings };
  const trivia: CommentSpan[] = [];
  const spans: [number, number][] = [];
  function visit(node: ts.Node): void {
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode)
      return;
    if (ts.isToken(node)) {
      spans.push([node.getStart(parsed, false), node.end]);
      return;
    }
    for (const child of node.getChildren(parsed)) visit(child);
  }
  visit(parsed);
  spans.sort((left, right) => left[0] - right[0]);
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    ts.LanguageVariant.Standard,
    source,
  );
  function scanTrivia(start: number, end: number): void {
    scanner.setText(source, start, end - start);
    for (
      let token = scanner.scan();
      token !== ts.SyntaxKind.EndOfFileToken;
      token = scanner.scan()
    ) {
      if (
        token === ts.SyntaxKind.SingleLineCommentTrivia ||
        token === ts.SyntaxKind.MultiLineCommentTrivia
      ) {
        const location = parsed.getLineAndCharacterOfPosition(scanner.getTokenStart());
        trivia.push({
          start: scanner.getTokenStart(),
          end: scanner.getTokenEnd(),
          finding: commentFinding({
            file,
            line: location.line + 1,
            column: location.character + 1,
            commentText: scanner.getTokenText(),
          }),
        });
      } else if (
        token === ts.SyntaxKind.ShebangTrivia &&
        (scanner.getTokenStart() !== 0 || classification.scanner !== 'typescript')
      ) {
        trivia.push({
          start: scanner.getTokenStart(),
          end: scanner.getTokenEnd(),
          finding: {
            file,
            line: parsed.getLineAndCharacterOfPosition(scanner.getTokenStart()).line + 1,
            message: `${file}: only a byte-zero JS/TS interpreter shebang is supported. Fix: ${shebangCompliantPath}.`,
            compliantPath: shebangCompliantPath,
          },
        });
      }
    }
  }
  let offset = 0;
  for (const [start, end] of spans) {
    if (start > offset) scanTrivia(offset, start);
    offset = Math.max(offset, end);
  }
  if (offset < source.length) scanTrivia(offset, source.length);
  return { parsedSpans: trivia };
}

export function scanAuthoredFile({
  file,
  source,
  classification = classifyAuthoredFile(file),
}: {
  readonly file: string;
  readonly source: string;
  readonly classification?: AuthoredFileClassification;
}): string[] {
  return scanAuthoredFileFindings({ file, source, classification }).map(
    (finding) => finding.message,
  );
}

type AuthoredFileScan = {
  findings: AuthoredFileFinding[];
  categories: { [category: string]: number };
  scanned: number;
  unsupportedFormats: { [format: string]: { count: number; example: string } };
};

function decodeAuthoredText({
  file,
  bytes,
}: {
  readonly file: string;
  readonly bytes: Uint8Array;
}):
  | { readonly kind: 'text'; readonly source: string }
  | { readonly kind: 'refused'; readonly finding: AuthoredFileFinding } {
  const decoded = decodeUtf8(bytes);
  if (decoded.kind === 'text') return decoded;
  return {
    kind: 'refused',
    finding: {
      file,
      message: `${file}: cannot prove zero comments in bytes that are not UTF-8 text, such as a UTF-16 file. Fix: ${encodingCompliantPath}.`,
      compliantPath: encodingCompliantPath,
      notText: true,
    },
  };
}

function scanAuthoredFiles({
  files,
  readBytes,
}: {
  readonly files: readonly string[];
  readonly readBytes: (file: string) => Uint8Array;
}): AuthoredFileScan {
  const findings: AuthoredFileFinding[] = [];
  const categories: AuthoredFileScan['categories'] = {};
  const unsupportedFormats: AuthoredFileScan['unsupportedFormats'] = {};
  let scanned = 0;
  for (const file of files) {
    const classification = classifyAuthoredFile(file);
    categories[classification.category] = (categories[classification.category] ?? 0) + 1;
    if (classification.scanner === 'unsupported') {
      const entry = unsupportedFormats[classification.format] ?? { count: 0, example: file };
      entry.count += 1;
      unsupportedFormats[classification.format] = entry;
    }
    if (classification.category === 'unclassified') {
      findings.push({
        file,
        message: `${file}: unclassified tracked file; define its technical format or material category in authored-files.json. Do not add a policy exemption.`,
        compliantPath:
          'define its technical format or material category in authored-files.json; do not add a policy exemption',
      });
      continue;
    }
    if (classification.scanner) {
      const decoded = decodeAuthoredText({ file, bytes: readBytes(file) });
      if (decoded.kind === 'text')
        findings.push(
          ...scanAuthoredFileFindings({ file, source: decoded.source, classification }),
        );
      else if (classification.scanner === 'unsupported')
        findings.push(unsupportedFormatFinding({ file, classification }));
      else findings.push(decoded.finding);
      scanned += 1;
    }
  }
  return { findings, categories, scanned, unsupportedFormats };
}

export type AuthoredFilesResult = {
  failures: string[];
  categories: AuthoredFileScan['categories'];
  scanned: number;
  unsupportedFormats: AuthoredFileScan['unsupportedFormats'];
};

const scanResult = ({
  findings,
  categories,
  scanned,
  unsupportedFormats,
}: AuthoredFileScan): AuthoredFilesResult => ({
  failures: findings.map((finding) => finding.message),
  categories,
  scanned,
  unsupportedFormats,
});

export function checkAuthoredFiles({
  files,
  readBytes,
}: {
  readonly files: readonly string[];
  readonly readBytes: (file: string) => Uint8Array;
}): AuthoredFilesResult {
  return scanResult(scanAuthoredFiles({ files, readBytes }));
}

function markdownPlacementGuidance(policy: MarkdownPlacementPolicy): string {
  return `keep plans, notes, status reports and handoffs outside the repository; put documentation under ${policy.allowedRoots.join(' or ')}, or in a package ${policy.packageReadmeName}`;
}

export function checkMarkdownPlacement({
  files,
  policy = markdownPlacement,
}: {
  readonly files: readonly string[];
  readonly policy?: MarkdownPlacementPolicy;
}): string[] {
  const tracked = new Set(files);
  const isMarkdown = (file: string): boolean =>
    policy.extensions.includes(extname(file).toLowerCase());
  const isPackageReadme = (file: string): boolean =>
    basename(file) === policy.packageReadmeName &&
    tracked.has(posix.join(posix.dirname(file), 'package.json'));
  const isAllowed = (file: string): boolean =>
    policy.allowedFiles.includes(file) ||
    policy.allowedRoots.some((root) => matchesRepositoryRoot(file, root)) ||
    isPackageReadme(file);
  const isThirdPartyOrGenerated = (file: string): boolean =>
    ['generated', 'vendored'].includes(classifyAuthoredFilePath(file).category);
  const guidance = markdownPlacementGuidance(policy);
  return files
    .filter((file) => isMarkdown(file) && !isAllowed(file) && !isThirdPartyOrGenerated(file))
    .map(
      (file) => `${file}: markdown outside the kept documentation files and roots; ${guidance}.`,
    );
}

function trackedRepositoryFiles(repoRoot: string): string[] {
  const files = execFileSync('git', ['ls-files', '-z', '--cached'], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
    .split('\0')
    .filter(Boolean);
  return [...new Set(files)];
}

function readRepositoryBytes(repoRoot: string, file: string): Uint8Array {
  const fullPath = join(repoRoot, file);
  if (!lstatSync(fullPath).isFile())
    throw new Error(
      `${file}: checked authored files must be regular files, not symlinks; put authored content in its owning module.`,
    );
  return readFileSync(fullPath);
}

function repositoryModuleFailures(repoRoot: string, files: readonly string[]): string[] {
  try {
    return ownershipFailures({ modules: readModules(repoRoot), files });
  } catch (error) {
    if (error instanceof ModulesError)
      return error.failures.map((failure) => `${modulesPath}: ${failure}`);
    throw error;
  }
}

export function checkRepositoryAuthoredFiles(): AuthoredFilesResult {
  const repoRoot = resolve(dirname(scriptPath), '../..');
  const files = trackedRepositoryFiles(repoRoot);
  const scan = scanAuthoredFiles({
    files,
    readBytes: (file) => readRepositoryBytes(repoRoot, file),
  });
  const refusedText = new Set(
    scan.findings.filter((finding) => finding.notText).map((finding) => finding.file),
  );
  const readTextOnce = (file: string): TrackedText => {
    try {
      return readTrackedFile({ repoRoot, file });
    } catch (cause) {
      return { kind: 'refused', failure: unreadableTrackedFile({ file, cause }) };
    }
  };
  const texts = new Map<string, TrackedText>();
  const readSource = (file: string): string | undefined => {
    if (refusedText.has(file)) return undefined;
    const text = texts.get(file) ?? readTextOnce(file);
    texts.set(file, text);
    return text.kind === 'text' ? text.source : undefined;
  };
  const addressFailures = findPersonalEmailAddresses({ files, readSource });
  const referenceFailures = checkInternalReferences({ files, readSource });
  const textFailures = [...texts.values()].flatMap((text) =>
    text.kind === 'refused' ? [text.failure] : [],
  );
  const result = scanResult(scan);
  return {
    ...result,
    failures: [
      ...result.failures,
      ...repositoryModuleFailures(repoRoot, files),
      ...textFailures,
      ...addressFailures,
      ...referenceFailures,
      ...checkMarkdownPlacement({ files }),
    ],
  };
}

function main(): void {
  if (process.argv.length > 2) throw new Error('Usage: check-authored-files.ts');
  const result = checkRepositoryAuthoredFiles();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result.failures.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
