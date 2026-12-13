import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  checkAuthoredFiles,
  checkMarkdownPlacement,
  classifyAuthoredFile,
  scanAuthoredFile,
  scanAuthoredFileFindings,
} from './check-authored-files.ts';
import { authoredFormats } from './authored-file-classification.ts';
import { requireLane } from '../../tests/applicability.js';
import { matching } from '../../tests/matchers.js';

function check(sources: Record<string, string | Uint8Array>) {
  return checkAuthoredFiles({
    files: Object.keys(sources),
    readBytes: (file: string) => {
      const source = sources[file];
      if (source === undefined) throw new Error(`the fixture has no source for ${file}`);
      return typeof source === 'string' ? Buffer.from(source, 'utf8') : source;
    },
  });
}

describe('Authored technical inventory', () => {
  it('classifies source, fixtures, scripts, workflow and generated configuration without guessing from directory names', () => {
    const paths = [
      ['control/payment.ts', 'authored', 'javascript'],
      ['features/payments/tests/fixtures/payment.ts', 'authored-fixture', 'javascript'],
      ['features/payments/tests/fixtures/rejected.ts.input', 'negative-input', 'raw-fixture'],
      ['scripts/security/scan.sh', 'authored', 'shell'],
      ['.githooks/pre-commit', 'authored', 'shell'],
      ['.github/workflows/ci.yml', 'authored', 'yaml'],
      ['internal/deploy/render.yaml.example', 'authored', 'yaml'],
      ['.env.example', 'authored', 'dotenv'],
      ['internal/apps/relay/Dockerfile', 'authored', 'dockerfile'],
      ['.gitignore', 'authored', 'ignore-list'],
      ['docs/.gitignore', 'authored', 'ignore-list'],
      ['.npmrc', 'authored', 'ini'],
      ['formal/MoneyActions.tla', 'authored', 'tla-plus'],
      ['formal/configs/limits.cfg', 'authored', 'tla-plus'],
      ['apps/local-runtime/src/adapters/peer-uid.c', 'authored', 'c'],
      ['docs/src/styles/docs.css', 'authored', 'css'],
      ['docs/src/styles/theme.scss', 'authored', 'css-preprocessor'],
      ['docs/src/styles/theme.sass', 'authored', 'css-preprocessor'],
      ['docs/src/styles/theme.less', 'authored', 'css-preprocessor'],
      ['docs/public/BingSiteAuth.xml', 'authored', 'xml'],
      ['docs/public/icon.svg', 'authored', 'markup'],
      ['internal/apps/relay/Makefile', 'authored', 'makefile'],
      ['features/generated/settings.json', 'authored', 'json'],
      ['features/payments/tests/fixtures/records.jsonl', 'authored-fixture', 'jsonl'],
      ['apps/local-runtime/.generated/runtime/manifest.json', 'generated', undefined],
      ['vendor/library.js', 'vendored', undefined],
      ['patches/library.patch', 'patch', undefined],
      ['features/legal/rules.ts', 'authored', 'javascript'],
      ['features/payments/Cargo.lock', 'lockfile', undefined],
    ] as const;
    for (const [file, category, format] of paths) {
      expect(classifyAuthoredFile(file), file).toMatchObject({ category });
      expect(classifyAuthoredFile(file).format, file).toBe(format);
    }
  });

  it('treats the upstream pstack paths that .agents/pstack.json lists as vendored and leaves Stendar skills authored', () => {
    const paths = [
      ['.agents/skills/statechart/scripts/statechart.ts', 'vendored'],
      ['.agents/skills/poteto-mode/scripts/watch-pr/watch-pr', 'vendored'],
      ['.agents/docs/harness/claude-code.md', 'vendored'],
      ['.agents/skills/verify-stendar/helpers/verify-stendar.sh', 'authored'],
      ['.agents/skills/statechart-local/run.ts', 'authored'],
    ] as const;
    for (const [file, category] of paths) {
      expect(classifyAuthoredFile(file), file).toMatchObject({ category });
    }
  });

  it('treats the committed .claude/skills link as nontechnical by its full path only', () => {
    expect(classifyAuthoredFile('.claude/skills')).toMatchObject({ category: 'nontechnical' });
    expect(classifyAuthoredFile('tools/skills')).toMatchObject({ category: 'unclassified' });
  });

  it('rejects unclassified tracked files even outside the new tree', () => {
    expect(check({ 'sdk/example/program.xyz': 'unknown language' }).failures).toEqual([
      matching.stringContaining('unclassified tracked file'),
    ]);
  });

  it('scans each JSONL record as an independent JSON value', () => {
    expect(
      scanAuthoredFile({
        file: 'features/payments/tests/fixtures/records.jsonl',
        source: '{"id":1}\n{"id":2}\n',
        classification: {
          category: 'authored-fixture',
          format: 'jsonl',
          scanner: 'jsonl',
        },
      }),
    ).toEqual([]);
    expect(
      scanAuthoredFile({
        file: 'features/payments/tests/fixtures/records.jsonl',
        source: '{"id":1}\n// comment\n',
        classification: {
          category: 'authored-fixture',
          format: 'jsonl',
          scanner: 'jsonl',
        },
      }),
    ).toEqual([matching.stringContaining('invalid JSONL syntax')]);
  });

  it.each([
    ['empty file', ''],
    ['leading blank record', '\n{"id":1}\n'],
    ['interior blank record', '{"id":1}\n\n{"id":2}\n'],
    ['repeated trailing blank record', '{"id":1}\n\n'],
    ['whitespace-only record', '{"id":1}\n \n'],
  ])('rejects %s in JSONL', (_, source) => {
    expect(
      scanAuthoredFile({
        file: 'features/payments/tests/fixtures/records.jsonl',
        source,
        classification: {
          category: 'authored-fixture',
          format: 'jsonl',
          scanner: 'jsonl',
        },
      }),
    ).toEqual([matching.stringContaining('JSONL')]);
  });

  it('accepts one LF or CRLF line terminator after the final JSONL record', () => {
    for (const source of ['{"id":1}\n', '{"id":1}\r\n']) {
      expect(
        scanAuthoredFile({
          file: 'features/payments/tests/fixtures/records.jsonl',
          source,
          classification: {
            category: 'authored-fixture',
            format: 'jsonl',
            scanner: 'jsonl',
          },
        }),
      ).toEqual([]);
    }
  });

  const jsonlClassification = {
    category: 'authored-fixture',
    format: 'jsonl',
    scanner: 'jsonl',
  };

  it('rejects JSONL sources above the file byte limit', () => {
    expect(
      scanAuthoredFile({
        file: 'features/payments/tests/fixtures/records.jsonl',
        source: 'x'.repeat(1024 * 1024 + 1),
        classification: jsonlClassification,
      }),
    ).toEqual([matching.stringContaining('1048576-byte')]);
  });

  it('rejects JSONL records above the record byte limit', () => {
    expect(
      scanAuthoredFile({
        file: 'features/payments/tests/fixtures/records.jsonl',
        source: `${'x'.repeat(128 * 1024 + 1)}\n`,
        classification: jsonlClassification,
      }),
    ).toEqual([matching.stringContaining('131072-byte')]);
  });

  it('rejects JSONL sources above the record-count limit', () => {
    expect(
      scanAuthoredFile({
        file: 'features/payments/tests/fixtures/records.jsonl',
        source: `${Array.from({ length: 100_001 }, () => '0').join('\n')}\n`,
        classification: jsonlClassification,
      }),
    ).toEqual([matching.stringContaining('100000-record')]);
  });

  it('caps detailed JSONL diagnostics and reports the omitted count', () => {
    const failures = scanAuthoredFile({
      file: 'features/payments/tests/fixtures/records.jsonl',
      source: `${Array.from({ length: 25 }, () => 'invalid').join('\n')}\n`,
      classification: jsonlClassification,
    });
    expect(failures).toHaveLength(21);
    expect(failures.at(-1)).toContain('5 additional JSONL diagnostics omitted');
  });

  it('scans every authored file in the active workspace, whatever module owns it', () => {
    const result = check({
      'sdk/core/index.ts': '// library\nexport {};',
      'control/index.ts': '// new\nexport {};',
      'scripts/ci/release.mjs': '// tooling\nexport {};',
      '.githooks/pre-commit': '#!/usr/bin/env bash\n# hook\nexit 0\n',
      'features/payments/index.ts': 'export {};',
    });
    expect(result.scanned).toBe(5);
    expect(result.failures).toEqual([
      matching.stringContaining('sdk/core/index.ts:1:1: remove the comment'),
      matching.stringContaining('control/index.ts:1:1: remove the comment'),
      matching.stringContaining('scripts/ci/release.mjs:1:1: remove the comment'),
      matching.stringContaining('.githooks/pre-commit:2:1: remove the comment'),
    ]);
  });

  it('fails closed for unsupported formats anywhere in the workspace and names the required parser', () => {
    const result = check({
      'sdk/core/styles.scss': 'a {}',
      'control/main.rs': 'fn main() {}',
      'features/payments/fixtures/rejected.ts.input': '// rejected',
    });
    expect(result.failures).toHaveLength(3);
    expect(result.failures[0]).toContain(
      'no safe comment/suppression parser for css-preprocessor; add a css-preprocessor format-aware parser',
    );
    expect(result.failures[1]).toContain(
      'no safe comment/suppression parser for rust; add a rust format-aware parser',
    );
    expect(result.failures[2]).toContain(
      'no safe comment/suppression parser for raw-fixture; add a raw-fixture format-aware parser',
    );
  });

  describe('verification venue fixture configuration', () => {
    it('scans a YAML venue fixture configuration and rejects its comment', () => {
      const result = check({
        'tooling/verification-venue/fixtures/venue.yaml':
          'revision: verification-venue-config.v1 # reason\n',
      });

      expect(result.scanned).toBe(1);
      expect(result.failures).toEqual([
        matching.stringContaining(
          'tooling/verification-venue/fixtures/venue.yaml:1:40: remove the comment or suppression',
        ),
      ]);
    });

    it('scans and accepts a JSON venue fixture configuration', () => {
      const result = check({
        'tooling/verification-venue/fixtures/venue.json':
          '{"revision":"verification-venue-config.v1"}\n',
      });

      expect(result.scanned).toBe(1);
      expect(result.failures).toEqual([]);
    });
  });

  it('keeps executable fixture source in the comment check rather than treating fixtures as waivers', () => {
    expect(
      check({ 'control/tests/fixtures/invalid.ts': '// @ts-ignore\nexport {};' }).failures,
    ).toEqual([matching.stringContaining('remove the comment or suppression')]);
  });
});

describe('Parser-grounded comment and suppression checks', () => {
  it('rejects real JS and TS comments, including JSDoc, trailing, template-expression and JSX comments', () => {
    const inputs = [
      ['control/a.ts', '// @ts-ignore\nexport const a = 1;'],
      ['control/a.ts', '/** Public API */\nexport function a() {}'],
      ['control/a.js', 'export const a = 1; /* eslint-disable */'],
      ['control/a.ts', 'export const a = `value ${1 /* reason */}`;'],
      ['control/a.tsx', 'export const a = <div>{/* reason */}</div>;'],
      ['control/a.ts', '// no tokens'],
    ] as const;
    for (const [file, source] of inputs) {
      expect(scanAuthoredFile({ file, source }), source).toEqual([
        matching.stringContaining('remove the comment or suppression'),
      ]);
    }
  });

  it('does not confuse negative-input strings, regex, template text, JSX text or URLs with comments', () => {
    const inputs = [
      [
        'control/a.ts',
        'export const a = "// @ts-ignore"; export const b = "/* eslint-disable */";',
      ],
      ['control/a.js', 'export const a = /[/*]/; export const b = /https?:\\/\\//;'],
      ['control/a.ts', 'export const a = `/* text */ ${"// text"} // text`;'],
      [
        'control/a.tsx',
        'export const a = <div title="/* text */">// text https://example.test</div>;',
      ],
      ['control/a.ts', 'export const a = "https://example.test";'],
      ['control/a.json', '{"negative": "/* @ts-ignore */", "url": "https://example.test"}'],
    ] as const;
    for (const [file, source] of inputs)
      expect(scanAuthoredFile({ file, source }), source).toEqual([]);
  });

  it('rejects JSON configuration comments while preserving JSON string contents', () => {
    expect(
      scanAuthoredFile({
        file: 'control/settings.jsonc',
        source: '{/* reason */ "a": "// string"}',
      }),
    ).toEqual([matching.stringContaining('remove the comment or suppression')]);
  });

  it('accepts a byte-zero interpreter directive but rejects a displaced shebang', () => {
    expect(
      scanAuthoredFile({ file: 'control/run.mjs', source: '#!/usr/bin/env node\nexport {};' }),
    ).toEqual([]);
    expect(
      scanAuthoredFile({ file: 'control/run.mjs', source: '\n#!/usr/bin/env node\nexport {};' })
        .length,
    ).toBeGreaterThan(0);
  });

  it('fails closed on malformed syntax rather than claiming a clean scan', () => {
    expect(
      scanAuthoredFile({ file: 'control/broken.ts', source: 'export const a = "unterminated' }),
    ).toEqual(matching.arrayContaining([matching.stringContaining('invalid syntax')]));
  });

  function locatedFindings(file: string, source: string) {
    return scanAuthoredFileFindings({ file, source }).map(
      (finding: ReturnType<typeof scanAuthoredFileFindings>[number]) => ({
        file: finding.file,
        line: finding.line,
        compliantPath: finding.compliantPath,
      }),
    );
  }
  const removeComment =
    'remove the comment or suppression; preserve required reasoning in names, types, tests, or policy documents';
  const fixSyntax = 'fix the syntax so the parser can prove zero comments';

  describe('YAML files under the YAML grammar', () => {
    const file = 'control/settings.yaml';
    const yamlParserStopped: unknown = matching.stringContaining(
      `${file}: cannot prove zero comments for invalid syntax: the YAML parser stopped: `,
    );

    it('rejects every YAML comment on its line, including trailing, block scalar header and later document comments', () => {
      expect(
        locatedFindings(
          file,
          [
            '# leading reason',
            'name: check # trailing reason',
            'run: | # header reason',
            '  echo ready',
            '---',
            '# second document reason',
            'other: true',
            '',
          ].join('\n'),
        ),
      ).toEqual([1, 2, 3, 6].map((line) => ({ file, line, compliantPath: removeComment })));
    });

    it('does not treat a hash inside a quoted string, a plain scalar or a block scalar as a comment', () => {
      expect(
        locatedFindings(
          file,
          [
            'double: "# not a comment"',
            "single: '# not a comment'",
            'url: https://example.test/#anchor',
            'folded: >',
            '  # folded text',
            'literal: |',
            '  # literal text',
            '  echo "# shell text"',
            '',
          ].join('\n'),
        ),
      ).toEqual([]);
    });

    it('rejects comments in workflow shell steps while preserving quoted hashes and heredoc bodies', () => {
      const workflow = '.github/workflows/check.yml';
      const source = [
        'jobs:',
        '  check:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - run: |',
        '          # Bootstrap the checkout',
        '          echo "# quoted"',
        "          cat <<'EOF'",
        '          # data',
        '          EOF',
        '      - shell: sh',
        '        run: |',
        '          echo done # trailing comment',
        '      - shell: python',
        '        run: |',
        '          print("""',
        '          # data',
        '          """)',
        '      - run: >-',
        '          echo "# data"',
        '          # folded trailing comment',
        "      - run: 'echo done # inline comment'",
        '      - run: "echo \\"# data\\" # inline comment"',
        "      - run: 'echo",
        '          "# quoted data" # multiline comment\'',
        '      - run: "echo done',
        '          # explanatory comment"',
        '      - run: echo done',
        '          ;#plain shell comment',
        '',
      ].join('\n');
      expect(locatedFindings(workflow, source)).toEqual(
        [6, 13, 21, 22, 23, 25, 27, 29].map((line) => ({
          file: workflow,
          line,
          compliantPath: removeComment,
        })),
      );
    });

    it('reports an anchored script once at its definition across aliased workflow steps and jobs', () => {
      const workflow = '.github/workflows/check.yml';
      const source = [
        'env:',
        '  SHELL: &shell bash',
        '  SCRIPT: &script |',
        '    echo done # anchored shell comment',
        'jobs:',
        '  check: &job',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - &step',
        '        shell: *shell',
        '        run: *script',
        '      - *step',
        '  again: *job',
        '',
      ].join('\n');
      expect(locatedFindings(workflow, source)).toEqual([
        { file: workflow, line: 4, compliantPath: removeComment },
      ]);
    });

    it('reports an unterminated heredoc at its workflow line under an inherited shell', () => {
      const workflow = '.github/workflows/check.yaml';
      const source = [
        'defaults: {run: {shell: python}}',
        'jobs:',
        '  check:',
        '    defaults: {run: {shell: bash}}',
        '    steps:',
        '      - run: |',
        '          cat <<EOF',
        '          data',
        '',
      ].join('\n');
      expect(locatedFindings(workflow, source)).toEqual([
        { file: workflow, line: 7, compliantPath: fixSyntax },
      ]);
    });

    it('fails closed on invalid YAML and names the line of the error', () => {
      expect(locatedFindings(file, 'name: check\nname: duplicate\n')).toEqual([
        { file, line: 2, compliantPath: fixSyntax },
      ]);
    });

    it('names the file with a comment or syntax finding instead of crashing for collections nested 500 to 1500 deep', () => {
      for (let depth = 500; depth <= 1500; depth += 25) {
        const findings = locatedFindings(
          file,
          `a: ${'['.repeat(depth)}1${']'.repeat(depth)} # reason\n`,
        );
        expect(findings.length, `depth ${depth}`).toBeGreaterThan(0);
        for (const finding of findings) {
          expect(finding.file, `depth ${depth}`).toBe(file);
          expect([removeComment, fixSyntax], `depth ${depth}`).toContain(finding.compliantPath);
        }
      }
    });

    it('names the file with a syntax finding instead of crashing for block sequences, explicit keys and anchors nested 10,000 deep', () => {
      const sources = [
        `${'- '.repeat(10_000)}x # c\n`,
        `${'? '.repeat(10_000)}x\n`,
        `${'- &a '.repeat(10_000)}x\n`,
      ];
      for (const source of sources) {
        expect(scanAuthoredFileFindings({ file, source }), source.slice(0, 10)).toEqual([
          {
            file,
            message: yamlParserStopped,
            compliantPath: fixSyntax,
          },
        ]);
      }
    });

    it('still names every gitleaks allow marker after the syntax finding when a deep block sequence stops the YAML parser', () => {
      const gitleaksAllow = ['gitleaks', 'allow'].join(':');
      const removeMarker =
        'remove the gitleaks allow marker; list a synthetic fixture in scripts/security/secret-path-policy.json instead';
      const markerFinding = (line: number, column: number) => ({
        file,
        line,
        message: `${file}:${line}:${column}: ${removeMarker}.`,
        compliantPath: removeMarker,
        suppressionDirective: gitleaksAllow,
        suppressionOnly: true,
      });
      expect(
        scanAuthoredFileFindings({
          file,
          source: `${'- '.repeat(10_000)}x # ${gitleaksAllow}\nb: "${gitleaksAllow}"\n`,
        }),
      ).toEqual([
        {
          file,
          message: yamlParserStopped,
          compliantPath: fixSyntax,
        },
        markerFinding(1, 20_005),
        markerFinding(2, 5),
      ]);
    });

    it('rethrows a YAML parser error that is not a stack overflow', () => {
      expect(() => {
        Reflect.apply(scanAuthoredFileFindings, undefined, [{ file, source: 42 }]);
      }).toThrow(new TypeError('source is not a string'));
    });
  });

  describe('TOML files under the TOML 1.0 grammar', () => {
    const file = 'control/settings.toml';

    it('rejects every TOML comment on its line, including trailing, array and table header comments', () => {
      expect(
        locatedFindings(
          file,
          [
            '# leading reason',
            'title = "check" # trailing reason',
            'values = [',
            '  1, # inside the array',
            '  2,',
            ']',
            '[table] # header reason',
            '',
          ].join('\n'),
        ),
      ).toEqual([1, 2, 4, 7].map((line) => ({ file, line, compliantPath: removeComment })));
    });

    it('does not treat a hash inside a basic, literal, multi-line string or quoted key as a comment', () => {
      expect(
        locatedFindings(
          file,
          [
            'basic = "# not a comment \\" # still text"',
            "literal = '# not a comment'",
            'multiline = """',
            '# not a comment ""',
            '"""',
            "regex = '''(?i)#[a-z]+'''",
            "multiline_literal = '''",
            "# not a comment ''",
            "'''",
            '"quoted # key" = true',
            '',
          ].join('\n'),
        ),
      ).toEqual([]);
    });

    it('fails closed on invalid TOML and names the line of the error', () => {
      expect(locatedFindings(file, 'a = 1\nb = "unterminated\n')).toEqual([
        { file, line: 2, compliantPath: fixSyntax },
      ]);
    });

    it('names the file with a syntax finding instead of crashing for arrays and inline tables nested too deeply to parse', () => {
      const depth = 20_000;
      const sources = [
        `a = ${'['.repeat(depth)}${']'.repeat(depth)}\n`,
        `a = ${'{ b = '.repeat(depth)}1${' }'.repeat(depth)}\n`,
      ];
      for (const source of sources) {
        expect(locatedFindings(file, source), source.slice(0, 12)).toEqual([
          { file, line: undefined, compliantPath: fixSyntax },
        ]);
      }
    });

    it('scans a TOML file that starts with a byte order mark and counts the mark as column 1', () => {
      expect(scanAuthoredFileFindings({ file, source: '\uFEFF# c\na = 1\n' })).toEqual([
        {
          file,
          line: 1,
          message: `${file}:1:2: ${removeComment}.`,
          compliantPath: removeComment,
        },
      ]);
    });

    it('finds no comment in a TOML file that holds only a byte order mark', () => {
      expect(scanAuthoredFileFindings({ file, source: '\uFEFF' })).toEqual([]);
    });

    it('keeps gitleaks allow marker offsets aligned with the original source after a TOML byte order mark', () => {
      const gitleaksAllow = ['gitleaks', 'allow'].join(':');
      const removeMarker =
        'remove the gitleaks allow marker; list a synthetic fixture in scripts/security/secret-path-policy.json instead';
      expect(
        scanAuthoredFileFindings({
          file,
          source: `\uFEFF# fixture ${gitleaksAllow}\na = "${gitleaksAllow}"\n`,
        }),
      ).toEqual([
        {
          file,
          line: 1,
          message: `${file}:1:2: ${removeComment}.`,
          compliantPath: removeComment,
          suppressionDirective: gitleaksAllow,
        },
        {
          file,
          line: 2,
          message: `${file}:2:6: ${removeMarker}.`,
          compliantPath: removeMarker,
          suppressionDirective: gitleaksAllow,
          suppressionOnly: true,
        },
      ]);
    });

    it('fails closed on a second leading byte order mark or one after the start of a TOML file', () => {
      expect(locatedFindings(file, '\uFEFF\uFEFFa = 1\n')).toEqual([
        { file, line: 1, compliantPath: fixSyntax },
      ]);
      expect(locatedFindings(file, 'a = 1\n\uFEFF# c\n')).toEqual([
        { file, line: 2, compliantPath: fixSyntax },
      ]);
    });

    it('rejects syntax that only TOML 1.1 allows, because the scan targets TOML 1.0', () => {
      expect(locatedFindings(file, 'escape = "\\x41"\n')).toEqual([
        { file, line: 1, compliantPath: fixSyntax },
      ]);
      expect(locatedFindings(file, 'point = { x = 1, y = 2, }\n')).toEqual([
        { file, line: 1, compliantPath: fixSyntax },
      ]);
    });

    it("parses the repository's .gitleaks.toml, including its triple-quoted regex strings, without a syntax finding", () => {
      const source = readFileSync(join(process.cwd(), '.gitleaks.toml'), 'utf8');

      expect(source).toContain("'''");
      for (const finding of locatedFindings('.gitleaks.toml', source)) {
        expect(finding.compliantPath, `line ${finding.line}`).toBe(removeComment);
      }
    });
  });

  describe('shell scripts under a quote, expansion and heredoc aware lexer', () => {
    const file = 'scripts/ci/run.sh';
    const lines = (...source: string[]) => [...source, ''].join('\n');

    it('rejects a full-line, indented, trailing and command-substitution comment', () => {
      expect(
        locatedFindings(
          file,
          lines(
            '#!/usr/bin/env bash',
            '# leading reason',
            '  # indented reason',
            'echo ok # trailing reason',
            'value="$(',
            '  # inside a substitution',
            '  date',
            ')"',
            'echo done;# after an operator',
          ),
        ),
      ).toEqual([2, 3, 4, 6, 9].map((line) => ({ file, line, compliantPath: removeComment })));
    });

    it('accepts a byte-zero shebang but rejects one on a later line', () => {
      expect(locatedFindings(file, lines('#!/usr/bin/env bash', 'exit 0'))).toEqual([]);
      expect(locatedFindings(file, lines('', '#!/usr/bin/env bash'))).toEqual([
        { file, line: 2, compliantPath: removeComment },
      ]);
    });

    it('does not treat a hash inside quotes, expansions, words, arithmetic or heredocs as a comment', () => {
      expect(
        locatedFindings(
          file,
          lines(
            "echo \"a # b\" 'c # d' $'e\\' # f'",
            'echo $# ${#items[@]} ${value#prefix} ${value##*/} word#tail \\#escaped',
            'key=k; line="k=v"; echo "${line#"$key"=}"',
            'echo $((16#ff)) "$(printf "%s" "# quoted in a substitution")"',
            'cat <<EOF',
            '# heredoc body',
            'EOF',
            'cat <<\'QUOTED\' <<-"TABBED"',
            '# quoted heredoc body',
            'QUOTED',
            '\t# tabbed heredoc body',
            '\tTABBED',
            'cat <<< "# here-string"',
          ),
        ),
      ).toEqual([]);
    });

    it('fails closed on an unclosed quote, substitution or heredoc', () => {
      for (const source of [
        lines('echo "unclosed'),
        lines('echo $(date'),
        lines('cat <<EOF', 'never ends'),
      ]) {
        expect(locatedFindings(file, source), source).toEqual([
          matching.objectContaining({ file, compliantPath: fixSyntax }),
        ]);
      }
    });

    it('names a shellcheck suppression in a shell comment', () => {
      expect(
        scanAuthoredFileFindings({
          file,
          source: lines('# shellcheck disable=SC2086', 'echo $value'),
        }),
      ).toEqual([
        matching.objectContaining({ line: 1, suppressionDirective: 'shellcheck disable' }),
      ]);
    });
  });

  describe('configuration files under their own comment rules', () => {
    const findingLines = (file: string, source: string) =>
      locatedFindings(file, source).map((finding) => [finding.line, finding.compliantPath]);

    it('rejects ignore-list comments on their own line but keeps a hash inside a pattern', () => {
      for (const file of ['.gitignore', 'docs/.gitignore', '.dockerignore', '.gitattributes']) {
        expect(findingLines(file, '# reason\nbuild#cache/\n  # indented\n'), file).toEqual([
          [1, removeComment],
          [3, removeComment],
        ]);
      }
    });

    it('rejects a hash anywhere in the Node version file', () => {
      expect(findingLines('.nvmrc', '# reason\n22.23.5 # trailing\n22.23.6\n')).toEqual([
        [1, removeComment],
        [2, removeComment],
      ]);
    });

    it('rejects dotenv comments, including a trailing one after an unquoted value, but not a hash in quotes', () => {
      for (const file of ['.env.example', 'apps/local-runtime/.env.example']) {
        expect(
          findingLines(file, '# reason\nA=1 # trailing\nB="x # y"\nC=\'z # w\'\nD=\n'),
          file,
        ).toEqual([
          [1, removeComment],
          [2, removeComment],
        ]);
      }
      expect(findingLines('.env.example', 'A="unclosed\n')).toEqual([[1, fixSyntax]]);
    });

    it('rejects ini semicolon and hash comments outside quotes', () => {
      expect(
        findingLines('.npmrc', '; reason\n# reason\nsave-exact=true ; trailing\nkey="a;b#c"\n'),
      ).toEqual([
        [1, removeComment],
        [2, removeComment],
        [3, removeComment],
      ]);
    });

    it('rejects a Dockerfile comment line, including a parser directive, but not a hash in an instruction', () => {
      expect(
        findingLines(
          'apps/relay/Dockerfile',
          '# syntax=docker/dockerfile:1\nFROM node:22\nRUN echo a#b\n',
        ),
      ).toEqual([[1, removeComment]]);
    });

    it('rejects TLA+ line and nested block comments in a module or a TLC configuration, but not a comment marker in a string', () => {
      expect(
        findingLines(
          'formal/MoneyActions.tla',
          '---- MODULE M ----\n(* reason (* nested *) still *)\nX == "a \\\\* b (* c"\nY == 1 \\* trailing\n====\n',
        ),
      ).toEqual([
        [2, removeComment],
        [4, removeComment],
      ]);
      expect(findingLines('formal/configs/limits.cfg', '\\* reason\nSPECIFICATION Spec\n')).toEqual(
        [[1, removeComment]],
      );
      expect(findingLines('formal/MoneyActions.tla', '(* open\nX == 1\n')).toEqual([
        [1, fixSyntax],
      ]);
      expect(findingLines('formal/MoneyActions.tla', 'X == "open\n')).toEqual([[1, fixSyntax]]);
    });

    const cFile = 'apps/local-runtime/src/adapters/peer-uid.c';
    const hidden = 'int hidden;\n';

    const traditionalOnly = '#define E\nint a = 4 /E/ 2\n;\n';

    const cComments: readonly (readonly [string, string, readonly number[]])[] = [
      [
        'line, continued line and block comments beside quotes in characters',
        "#include <node_api.h>\n/* reason */\nint a = 1; // trailing \\\nstill the comment\nchar q = '\"';\nchar e = '\\'';\n",
        [2, 3],
      ],
      ['an opener that a line splice divides', 'int a;\n/\\\n/ hidden\n', [2]],
      [
        'an opener and a closer that line splices divide, one with a carriage return and a line feed',
        'int a;\n/\\\r\n* hidden *\\\n/\n',
        [2],
      ],
      [
        'an opener that a line splice with a form feed divides',
        'int a;\n/\\\f\n* hidden */\n',
        [2],
      ],
      [
        'an opener that a line splice with a vertical tab divides',
        'int a;\n/\\\v\n/ hidden\nint b;\n',
        [2],
      ],
      ['a quote in an angle header name', `#include <a'b.h> /* '\n${hidden}*/\nint a;\n`, [1]],
      [
        'a double quote in an angle header name',
        `#include <a"b.h> /* "\n${hidden}*/\nint a;\n`,
        [1],
      ],
      [
        'a quote in a header name after the digraph for the number sign',
        `%:include <a'b.h> /* '\n${hidden}*/\nint a;\n`,
        [1],
      ],
      [
        'a comment after an angle header name that holds a comment opener',
        '#include <a/*b.h>\nint a; /* hidden */\n',
        [2],
      ],
    ];

    const removeTheComment = 'Remove the comment';
    const closeTheLiteral = 'Close it on the line where it opens';
    const endWithLineFeed = 'End each line with a line feed';
    const removeOrEscape = 'Remove it, or write it as an escape';
    const escapeQuestionMark = 'write one of the question marks as';
    const usePragmaLine = 'Use a #pragma line';
    const writeNameInFull = 'Write the joined name out in full';
    const splitTheMarker = 'write the marker as two adjacent strings';

    const cRefusals: readonly (readonly [string, string, number, string])[] = [
      ['a block comment that never closes', 'int a;\n/* open\n', 2, removeTheComment],
      ['a string that never closes on its line', 'char *s = "open;\n', 1, closeTheLiteral],
      [
        'a carriage return with no line feed in a line splice',
        'int a;\n/\\\r* hidden */\n',
        2,
        endWithLineFeed,
      ],
      [
        'carriage returns with no line feed between preprocessor lines',
        "#if 0\r#include <a'b.h>\r/* \r#endif\r */\r#include <c'd.h>\r#endif\nint a;\n",
        1,
        endWithLineFeed,
      ],
      [
        'a control character in a line splice',
        `int a;\n/\\\x01\n/\n${hidden}int b;\n`,
        2,
        removeOrEscape,
      ],
      [
        'a control character before a directive',
        `\x01#include <a'b.h> /* '\n${hidden}*/\nint b;\n`,
        1,
        removeOrEscape,
      ],
      ['a trigraph', 'int a;\n/??/\n* hidden */\n', 2, escapeQuestionMark],
      [
        'a comment opener in an angle header name',
        '#include <a/*b.h>\nint a;\n',
        1,
        splitTheMarker,
      ],
      ['a comment marker in a string', 'const char *s = "a // b";\nint a;\n', 1, splitTheMarker],
      ['a comment marker in a character', "int a = '/*';\nint b;\n", 1, splitTheMarker],
      [
        'a quote directly after a number',
        `#define M 1'2' /* '\n${hidden}*/\nint a;\n`,
        1,
        splitTheMarker,
      ],
      [
        'a quote after a number that ends in a letter outside ASCII',
        `int a = 1\u00e9'a /* ' */;\n`,
        1,
        splitTheMarker,
      ],
      [
        'a quote after a number that ends in a universal character name',
        `int a = 1\\u00e9'a /* ' */;\n`,
        1,
        splitTheMarker,
      ],
      [
        'a quote in an angle header name after a byte order mark',
        `\ufeff#include <a'b.h> /* '\n${hidden}*/\nint a;\n`,
        1,
        splitTheMarker,
      ],
      [
        'a backslash in a quoted header name',
        `#include "a\\" /* "\n${hidden}*/\nint a;\n`,
        1,
        splitTheMarker,
      ],
      [
        'a quote in a header name that a has-include test names',
        `#if __has_include(<a'b.h>) /* '\n${hidden}*/\n#endif\nint a;\n`,
        1,
        splitTheMarker,
      ],
      [
        'a quote in a header name that a macro for the has-include test names',
        `#define HAS_HEADER __has_include\n#if HAS_HEADER(<a'b.h>) /* '\n${hidden}*/\n#endif\nint a;\n`,
        2,
        splitTheMarker,
      ],
      [
        'a backslash in a quoted header name that a macro for the has-include test names',
        `#define HAS_HEADER __has_include\n#if HAS_HEADER("a\\") /* "\n${hidden}*/\n#endif\nint a;\n`,
        2,
        splitTheMarker,
      ],
      [
        'a quote in a header name that a pragma names',
        `#pragma GCC dependency <a'b.h> /* '\n${hidden}*/\nint a;\n`,
        1,
        splitTheMarker,
      ],
      [
        'a comment in the string of a pragma operator',
        '_Pragma("message(\\"x\\") /* hidden */")\nint a;\n',
        1,
        usePragmaLine,
      ],
      [
        'a pragma operator whose string a macro builds with a comment in it',
        '#define STR(x) #x\n#define XSTR(x) STR(x)\n#define SL /\n_Pragma(XSTR(message("a") SL*hidden*SL))\nint a;\n',
        4,
        usePragmaLine,
      ],
      [
        'a paste operator that joins two slashes',
        `#define PASTE(a, b) a##b\n#define C PASTE(/, /)\nC ${hidden}int a;\n`,
        1,
        writeNameInFull,
      ],
      [
        'a paste operator written with digraphs',
        '#define CAT(a, b) a %:%: b\nint a;\n',
        1,
        writeNameInFull,
      ],
      [
        'a raw string before a comment',
        `static const char s[] = R"x(a"b)x" /* "\n${hidden}*/ R"y(c)y";\nint a;\n`,
        1,
        splitTheMarker,
      ],
      ...['L', 'u', 'U', 'u8'].map(
        (prefix) =>
          [
            `a raw string with the ${prefix} prefix before a comment`,
            `const void *s = ${prefix}R"x(a"b)x" /* "\n${hidden}*/ ${prefix}R"y(c)y";\nint a;\n`,
            1,
            splitTheMarker,
          ] as const,
      ),
    ];

    const cClean: readonly (readonly [string, string])[] = [
      [
        'header names that hold no comment marker',
        '#include <node_api.h>\n#include "sys/peer-uid.h"\n#if __has_include(<sys/ucred.h>)\n#endif\nint a = 1 < 2;\n',
      ],
      [
        'definitions, conditions, a pragma and an error line',
        '#define _GNU_SOURCE\n#define LIMIT 8\n#if defined(__linux__) && LIMIT < 9\n#pragma once\n#else\n#error "unsupported platform"\n#endif\nint a = LIMIT > 2;\n',
      ],
      [
        'strings, characters and a division',
        'int fooR = 1;\nconst char *s = "a" "/" "/" "b";\nchar q = \'"\';\nint b = fooR / 2;\n',
      ],
      ['digit separators in numbers', "int a = 1'000; int b = 0x1'F;\n"],
      [
        'slashes on both sides of an empty macro, which only the traditional preprocessor joins into a comment marker',
        traditionalOnly,
      ],
    ];

    it.each(cComments)('rejects C with %s', (_name, source, lines) => {
      expect(findingLines(cFile, source)).toEqual(lines.map((line) => [line, removeComment]));
    });

    it.each(cRefusals)(
      'refuses C with %s and names the way to write it, because it cannot prove that no compiler reads a comment there',
      (_name, source, line, path) => {
        expect(
          scanAuthoredFileFindings({ file: cFile, source }).map((finding) => [
            finding.line,
            finding.compliantPath,
            finding.message.includes(path),
          ]),
        ).toEqual([[line, fixSyntax, true]]);
      },
    );

    it.each(cClean)('finds no comment in C with %s', (_name, source) => {
      expect(findingLines(cFile, source)).toEqual([]);
    });

    const cCompilerNames = ['gcc', 'clang'];
    const cCompilers = (): readonly string[] =>
      cCompilerNames.filter((compiler) => spawnSync(compiler, ['--version']).status === 0);

    it.each([
      ['spaces', ' '.repeat(1024 * 1024)],
      ['tabs after a number sign', `#${'\t'.repeat(1024 * 1024)}`],
      ['spaces after an include directive', `#include${' '.repeat(1024 * 1024)}`],
      ['lines of spaces', `${' '.repeat(1023)}\n`.repeat(1024)],
      ['opening angle brackets after an include directive', `#include ${'<'.repeat(1024 * 1024)}`],
      ['backslashes', '\\'.repeat(1024 * 1024)],
      ['question marks', '?'.repeat(1024 * 1024)],
      ['number signs with spaces between them', '# '.repeat(512 * 1024)],
    ])('scans a megabyte of C that holds only %s in linear time', (_name, source) => {
      expect(findingLines(cFile, source)).toEqual([]);
    });

    it('passes C whose only comment marker the traditional preprocessor builds, because the native build does not use that mode', (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: cCompilers().includes('gcc'),
        reason: 'the probe needs the C compiler named gcc on the path',
      });
      const accepts = (flags: readonly string[]) =>
        spawnSync('gcc', ['-x', 'c', '-fsyntax-only', ...flags, '-'], {
          input: traditionalOnly,
          encoding: 'utf8',
        }).status === 0;

      expect({
        standard: accepts([]),
        traditional: accepts(['-traditional-cpp']),
        findings: findingLines(cFile, traditionalOnly),
      }).toEqual({ standard: false, traditional: true, findings: [] });
    });

    it('reports a comment or refuses the file for every C input in the comment, refusal and clean tables from which a compiler removes text in a standard mode or with Microsoft extensions', (context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: cCompilers().length === cCompilerNames.length,
        reason: 'the comparison needs the C compilers named gcc and clang on the path',
      });
      const headers = mkdtempSync(join(tmpdir(), 'stendar-c-headers-'));
      try {
        mkdirSync(join(headers, 'sys'));
        mkdirSync(join(headers, 'a'));
        for (const header of [
          "a'b.h",
          'a"b.h',
          'a\\',
          'node_api.h',
          'sys/peer-uid.h',
          'sys/ucred.h',
          'a/*b.h',
        ])
          writeFileSync(join(headers, header), '');
        const preprocessed = (
          compiler: string,
          mode: readonly string[],
          source: string,
          keepComments: boolean,
        ) =>
          spawnSync(
            compiler,
            [
              ...['-x', 'c', '-E', '-P', '-dD', '-nostdinc', '-I', headers],
              ...mode,
              ...(keepComments ? ['-CC'] : []),
              '-',
            ],
            { input: source, encoding: 'utf8' },
          );
        const removesText = (compiler: string, mode: readonly string[], source: string) => {
          const removed = preprocessed(compiler, mode, source, false);
          if (removed.status !== 0) return false;
          if (source.includes(hidden) && !removed.stdout.includes(hidden)) return true;
          const kept = preprocessed(compiler, mode, source, true);
          return kept.status === 0 && kept.stdout !== removed.stdout;
        };
        const modes = [[], ['-std=c17'], ['-std=c2x'], ['-fms-extensions']];
        const compilers = cCompilers();
        const rows = [...cComments, ...cRefusals, ...cClean];
        const removedFrom = rows
          .filter(([, source]) =>
            compilers.some((compiler) => modes.some((mode) => removesText(compiler, mode, source))),
          )
          .map(([name, source]) => ({ name, findings: findingLines(cFile, source).length }));

        expect(removedFrom.map(({ name }) => name)).toEqual(
          matching.arrayContaining([
            'an opener that a line splice divides',
            'a quote in an angle header name',
            'a quote in a header name that a macro for the has-include test names',
            'a raw string before a comment',
            'a pragma operator whose string a macro builds with a comment in it',
            'a paste operator that joins two slashes',
          ]),
        );
        expect(removedFrom.filter(({ findings }) => findings === 0)).toEqual([]);
        expect(
          cClean
            .filter(
              ([, source]) =>
                !compilers.some((compiler) =>
                  modes.some((mode) => preprocessed(compiler, mode, source, false).status === 0),
                ),
            )
            .map(([name]) => name),
        ).toEqual([]);
      } finally {
        rmSync(headers, { recursive: true, force: true });
      }
    });

    it('rejects CSS block comments, but not comment markers in strings, escapes or unquoted url values', () => {
      expect(
        findingLines(
          'docs/src/styles/docs.css',
          [
            ':root {',
            '  --a: "/* not */";',
            "  --b: 'x \\' /* still a string */';",
            '}',
            '/* reason */',
            '.a::before { content: "\\\\"; } /* trailing',
            '  spans lines */',
            '.b { background: url(https://example.test/*/a.png); }',
            '.c { background: URL( //cdn.example.test/x.png ); }',
            '.d { background: url("x.png") /* after a quoted url */; }',
            '.e\\/* { color: red; }',
            '.f { --g: myurl(/* in a function */); }',
            '.g { --h: #url(/* hash */) @url(/* at-keyword */); }',
            '.h { --i: a\\ url(/* escaped space */); }',
            '',
          ].join('\n'),
        ),
      ).toEqual([
        [5, removeComment],
        [6, removeComment],
        [10, removeComment],
        [12, removeComment],
        [13, removeComment],
        [13, removeComment],
        [14, removeComment],
      ]);
    });

    it('rejects a CSS block comment after a hex escape whose whitespace ends it before url(', () => {
      const file = 'docs/src/styles/docs.css';
      expect(findingLines(file, 'a{b:\\41 url(/*hidden*/)}\n')).toEqual([[1, removeComment]]);
      expect(findingLines(file, 'a{b:\\41\turl(/*hidden*/)}\n')).toEqual([[1, removeComment]]);
      expect(findingLines(file, 'a{b:\\41\r\nurl(/*hidden*/)}\n')).toEqual([[2, removeComment]]);
      expect(findingLines(file, 'a{b:\\4 url(/*hidden*/)}\n')).toEqual([[1, removeComment]]);
      expect(findingLines(file, 'a{b:\\000041 url(/*hidden*/)}\n')).toEqual([[1, removeComment]]);
    });

    it('fails closed on an unclosed CSS comment, an unclosed string or a malformed url value', () => {
      const file = 'docs/src/styles/docs.css';
      expect(findingLines(file, 'a {}\n/* open\n')).toEqual([[2, fixSyntax]]);
      expect(findingLines(file, 'a { content: "open\n}\n')).toEqual([[1, fixSyntax]]);
      expect(findingLines(file, 'a { background: url(x.png }\n')).toEqual([[1, fixSyntax]]);
      expect(findingLines(file, "a { background: url(x'y.png); }\n")).toEqual([[1, fixSyntax]]);
    });

    it('passes a stylesheet without comments through the authored-file check and fails one with a comment', () => {
      const file = 'docs/src/styles/docs.css';
      expect(check({ [file]: ':root {\n  --sl-color-accent: #087b89;\n}\n' }).failures).toEqual([]);
      expect(check({ [file]: '/* reason */\n:root {}\n' }).failures).toEqual([
        matching.stringContaining('remove the comment or suppression'),
      ]);
    });

    it('rejects XML comments, but not comment markers in attribute values, CDATA sections or processing instructions', () => {
      expect(
        findingLines(
          'docs/public/BingSiteAuth.xml',
          [
            '<?xml version="1.0"?>',
            '<?note <!-- in a processing instruction --> ?>',
            '<users note="--> in a double-quoted value" other = \'> --> in a single-quoted value\'>',
            '\t<user><![CDATA[<!-- in CDATA --> ]] > text]]></user>',
            '\t<!-- reason -->',
            '\t<user>A</user> <!-- trailing',
            '\t  spans lines -->',
            '</users>',
            '',
          ].join('\n'),
        ),
      ).toEqual([
        [5, removeComment],
        [6, removeComment],
      ]);
    });

    it('fails closed on an unclosed XML comment, CDATA section, processing instruction or tag, and on a DOCTYPE', () => {
      const file = 'docs/public/BingSiteAuth.xml';
      expect(findingLines(file, '<users>\n<!-- open\n</users>\n')).toEqual([[2, fixSyntax]]);
      expect(findingLines(file, '<users>\n<![CDATA[ open\n</users>\n')).toEqual([[2, fixSyntax]]);
      expect(findingLines(file, '<?xml version="1.0"\n<users/>\n')).toEqual([[1, fixSyntax]]);
      expect(findingLines(file, '<users>\n<user\n')).toEqual([[2, fixSyntax]]);
      expect(findingLines(file, '<users a="<!-- x" <!-- y -->\n')).toEqual([[1, fixSyntax]]);
      expect(findingLines(file, '<users a="open>\n</users>\n')).toEqual([[1, fixSyntax]]);
      expect(
        findingLines(file, '<?xml version="1.0"?>\n<!DOCTYPE users [<!-- hidden -->]>\n<users/>\n'),
      ).toEqual([[2, fixSyntax]]);
    });

    it('fails closed on a quote outside an attribute value, so a stray quote cannot hide a comment', () => {
      const file = 'docs/public/BingSiteAuth.xml';
      expect(findingLines(file, "<users'>\n<!-- hidden -->\n<x '>\n</users>\n")).toEqual([
        [1, fixSyntax],
      ]);
      expect(findingLines(file, "<a='>\n<!-- hidden -->\n'>\n")).toEqual([[1, fixSyntax]]);
      expect(findingLines(file, "<a b='x'c='<!-- hidden -->'>\n</a>\n")).toEqual([[1, fixSyntax]]);
      expect(findingLines(file, '<a b>\n<!-- hidden -->\n</a>\n')).toEqual([[1, fixSyntax]]);
    });

    it('fails closed on XML that holds a control character XML forbids', () => {
      const file = 'docs/public/BingSiteAuth.xml';
      expect(findingLines(file, '<a>\n\u0001<!-- hidden --></a>\n')).toEqual([[2, fixSyntax]]);
      expect(findingLines(file, '<a>\uFFFF</a>\n')).toEqual([[1, fixSyntax]]);
    });

    it('fails closed on XML that is not UTF-8, so another encoding cannot hide a comment', () => {
      const file = 'docs/public/BingSiteAuth.xml';
      expect(
        findingLines(
          file,
          '<?xml version="1.0" encoding="UTF-7"?>\n<a>+ADwAIQ-+AC0ALQ- hidden +AC0ALQA+-</a>\n',
        ),
      ).toEqual([[1, fixSyntax]]);
      const ebcdic = Buffer.from([
        0x4c, 0x81, 0x6e, 0x4c, 0x5a, 0x60, 0x60, 0x40, 0x60, 0x60, 0x6e,
      ]);
      expect(findingLines(file, ebcdic.toString('utf8'))).toEqual([[1, fixSyntax]]);
      expect(findingLines(file, '<?xml version="1.0" encoding="utf-8"?>\n<a/>\n')).toEqual([]);
      expect(findingLines(file, '\uFEFF\n<a/>\n')).toEqual([]);
    });

    it('fails closed on an XML declaration that is not a strict UTF-8 declaration at the start of the file, and on a processing instruction with no target', () => {
      const file = 'docs/public/BingSiteAuth.xml';
      const comment = '<a>+ADwAIQ-+AC0ALQ- hidden +AC0ALQA+-</a>\n';
      for (const declaration of [
        '\n<?xml version="1.0" encoding="UTF-7"?>\n',
        '<?xml version="1.0"encoding="UTF-7"?>\n',
        '<?xml version="1.0" encoding="UTF-7\'?>\n',
        '<?XML version="1.0" encoding="UTF-7"?>\n',
        '<a/><?xml version="1.0" encoding="UTF-7"?>\n',
      ]) {
        expect(findingLines(file, `${declaration}${comment}`), declaration).toEqual([
          [declaration.startsWith('\n') ? 2 : 1, fixSyntax],
        ]);
      }
      expect(
        findingLines(file, "<?xml version='1.0' encoding='UTF-8' standalone='yes'?>\n<a/>\n"),
      ).toEqual([]);
      expect(findingLines(file, '<?xml-stylesheet href="a.xsl"?>\n<a/>\n')).toEqual([]);
      for (const source of [
        '<? <!-- x --> ?><a/>\n',
        '<?<!-- x -->?><a/>\n',
        '<a><? <!-- x --> ?></a>\n',
      ])
        expect(findingLines(file, source), source).toEqual([[1, fixSyntax]]);
    });

    it('passes the Bing site verification file through the authored-file check and fails it with a comment', () => {
      const file = 'docs/public/BingSiteAuth.xml';
      const verification =
        '<?xml version="1.0"?>\n<users>\n\t<user>682A41BE097BE157C646F4E80D2A9D7C</user>\n</users>\n';
      expect(check({ [file]: verification }).failures).toEqual([]);
      expect(check({ [file]: `${verification}<!-- reason -->\n` }).failures).toEqual([
        matching.stringContaining('remove the comment or suppression'),
      ]);
    });

    it('keeps Sass, SCSS and Less fail-closed until a parser for their line comments exists', () => {
      for (const file of [
        'docs/src/styles/theme.scss',
        'docs/src/styles/theme.sass',
        'docs/src/styles/theme.less',
      ]) {
        expect(findingLines(file, 'a {\n  color: red;\n}\n'), file).toEqual([
          [
            undefined,
            'add a css-preprocessor format-aware parser in check-authored-files.ts and its contract tests before this file can enter the checked scope',
          ],
        ]);
      }
    });

    it('keeps Makefiles fail-closed until a Makefile parser exists', () => {
      expect(findingLines('apps/relay/Makefile', 'all:\n\techo ok\n')).toEqual([
        [
          undefined,
          'add a makefile format-aware parser in check-authored-files.ts and its contract tests before this file can enter the checked scope',
        ],
      ]);
    });

    it('does not count lint rule levels or scanner allowlists as suppressions', () => {
      expect(locatedFindings('.oxlintrc.json', '{"rules":{"no-console":"off"}}\n')).toEqual([]);
      expect(
        locatedFindings('.gitleaks.toml', '[[allowlists]]\ndescription = "fixture"\npaths = []\n'),
      ).toEqual([]);
    });
  });

  describe('the closed suppression directive list', () => {
    function directivesIn(file: string, source: string) {
      return scanAuthoredFileFindings({ file, source }).map(
        (finding: ReturnType<typeof scanAuthoredFileFindings>[number]) => ({
          line: finding.line,
          suppressionDirective: finding.suppressionDirective,
        }),
      );
    }

    it('names each directive that opens a JS or TS comment as a suppression on its comment line', () => {
      const inputs = [
        ['// eslint-disable-next-line no-console', 'eslint-disable-next-line'],
        ['/* eslint-disable */', 'eslint-disable'],
        ['x(); // eslint-disable-line', 'eslint-disable-line'],
        ['// oxlint-disable-next-line no-console', 'oxlint-disable-next-line'],
        ['/* oxlint-disable */', 'oxlint-disable'],
        ['x(); // oxlint-disable-line', 'oxlint-disable-line'],
        ['// @ts-ignore', '@ts-ignore'],
        ['/// @ts-expect-error: reason', '@ts-expect-error'],
        ['/** @ts-ignore */', '@ts-ignore'],
        ['// @ts-nocheck', '@ts-nocheck'],
        ['// biome-ignore lint/style: reason', 'biome-ignore'],
        ['/** biome-ignore-all lint/style: reason */', 'biome-ignore'],
        ['// Biome_Ignore lint/style: reason', 'biome-ignore'],
        ['// prettier-ignore', 'prettier-ignore'],
        ['/* c8 ignore next */', 'c8 ignore'],
        ['/* istanbul ignore next */', 'istanbul ignore'],
        ['// shellcheck disable=SC2086', 'shellcheck disable'],
        ['// yamllint disable-line rule:line-length', 'yamllint disable'],
      ];
      for (const [comment, directive] of inputs) {
        expect(directivesIn('control/a.ts', `export const a = 1;\n${comment}\n`), comment).toEqual([
          { line: 2, suppressionDirective: directive },
        ]);
      }
    });

    it('names the gitleaks allow marker and noqa as suppressions anywhere in a comment', () => {
      const gitleaksAllow = ['gitleaks', 'allow'].join(':');
      expect(directivesIn('control/a.ts', `x(); // fixture secret ${gitleaksAllow}\n`)).toEqual([
        { line: 1, suppressionDirective: gitleaksAllow },
      ]);
      expect(directivesIn('control/a.ts', 'x(); /* long line # NOQA: E501 */\n')).toEqual([
        { line: 1, suppressionDirective: 'noqa' },
      ]);
    });

    it('keeps a comment that only mentions a start-of-comment directive as a comment without a suppression', () => {
      const inputs = [
        '// never add eslint-disable here',
        '/** eslint-disable */',
        '// reason: @ts-ignore is banned',
        '/* see prettier-ignore */',
        '// eslint-disabled rules stay in configuration',
      ];
      for (const comment of inputs) {
        expect(directivesIn('control/a.ts', `${comment}\nexport {};\n`), comment).toEqual([
          { line: 1, suppressionDirective: undefined },
        ]);
      }
    });

    describe('in YAML and TOML comments', () => {
      const hashFiles: readonly (readonly [string, string])[] = [
        ['control/settings.yaml', 'a: 1'],
        ['control/settings.toml', 'a = 1'],
      ];

      it('names each directive that opens a YAML or TOML comment as a suppression on its comment line', () => {
        const inputs: readonly (readonly [string, string])[] = [
          ['# eslint-disable-next-line no-console', 'eslint-disable-next-line'],
          ['# eslint-disable', 'eslint-disable'],
          ['# eslint-disable-line', 'eslint-disable-line'],
          ['# oxlint-disable-next-line no-console', 'oxlint-disable-next-line'],
          ['# oxlint-disable', 'oxlint-disable'],
          ['# oxlint-disable-line', 'oxlint-disable-line'],
          ['# @ts-ignore', '@ts-ignore'],
          ['# @ts-expect-error: reason', '@ts-expect-error'],
          ['# @ts-nocheck', '@ts-nocheck'],
          ['# biome-ignore lint/style: reason', 'biome-ignore'],
          ['# prettier-ignore', 'prettier-ignore'],
          ['# c8 ignore next', 'c8 ignore'],
          ['# istanbul ignore next', 'istanbul ignore'],
          ['# shellcheck disable=SC2086', 'shellcheck disable'],
          ['# yamllint disable-line rule:line-length', 'yamllint disable'],
        ];
        for (const [file, entry] of hashFiles) {
          for (const [comment, directive] of inputs) {
            expect(directivesIn(file, `${entry}\n${comment}\n`), `${file}: ${comment}`).toEqual([
              { line: 2, suppressionDirective: directive },
            ]);
          }
        }
      });

      it('names the gitleaks allow marker and noqa as suppressions anywhere in a YAML or TOML comment', () => {
        const gitleaksAllow = ['gitleaks', 'allow'].join(':');
        const inputs: readonly (readonly [string, string])[] = [
          [`# fixture secret ${gitleaksAllow}`, gitleaksAllow],
          ['# noqa: E501', 'noqa'],
          ['# long line # NOQA', 'noqa'],
        ];
        for (const [file, entry] of hashFiles) {
          for (const [comment, directive] of inputs) {
            expect(directivesIn(file, `${entry} ${comment}\n`), `${file}: ${comment}`).toEqual([
              { line: 1, suppressionDirective: directive },
            ]);
          }
        }
      });

      it('keeps a YAML or TOML comment that only mentions a start-of-comment directive as a comment without a suppression', () => {
        const inputs = [
          '# never add eslint-disable here',
          '# reason: @ts-ignore is banned',
          '# see prettier-ignore',
          '# eslint-disabled rules stay in configuration',
        ];
        for (const [file, entry] of hashFiles) {
          for (const comment of inputs) {
            expect(directivesIn(file, `${comment}\n${entry}\n`), `${file}: ${comment}`).toEqual([
              { line: 1, suppressionDirective: undefined },
            ]);
          }
        }
      });
    });

    describe('gitleaks allow markers outside comments, which gitleaks honors anywhere on a line', () => {
      const gitleaksAllow = ['gitleaks', 'allow'].join(':');
      const removeMarker =
        'remove the gitleaks allow marker; list a synthetic fixture in scripts/security/secret-path-policy.json instead';

      it('names a marker inside a YAML quoted or plain scalar, block scalar or key as a suppression on its line', () => {
        const inputs: [string, number][] = [
          [`token: "fixture ${gitleaksAllow}"\n`, 1],
          [`token: 'fixture ${gitleaksAllow}'\n`, 1],
          [`token: fixture ${gitleaksAllow}\n`, 1],
          [`name: check\nrun: |\n  echo ${gitleaksAllow}\n`, 3],
          [`"${gitleaksAllow}": true\n`, 1],
        ];
        for (const [source, line] of inputs) {
          expect(directivesIn('control/settings.yaml', source), source).toEqual([
            { line, suppressionDirective: gitleaksAllow },
          ]);
        }
      });

      it('names a marker inside a TOML basic, literal or multi-line string or quoted key as a suppression on its line', () => {
        const inputs: [string, number][] = [
          [`token = "fixture ${gitleaksAllow}"\n`, 1],
          [`token = 'fixture ${gitleaksAllow}'\n`, 1],
          [`token = """\nfixture ${gitleaksAllow}\n"""\n`, 2],
          [`token = '''\nfixture ${gitleaksAllow}\n'''\n`, 2],
          [`"${gitleaksAllow}" = true\n`, 1],
        ];
        for (const [source, line] of inputs) {
          expect(directivesIn('control/settings.toml', source), source).toEqual([
            { line, suppressionDirective: gitleaksAllow },
          ]);
        }
      });

      it('names a marker inside a JSON, JSONL, JS or TS string, template, regex or label as a suppression on its line', () => {
        const inputs: [string, string, number][] = [
          ['control/settings.json', `{\n  "token": "x ${gitleaksAllow}"\n}\n`, 2],
          ['control/records.jsonl', `{"a":1}\n{"token":"x ${gitleaksAllow}"}\n`, 2],
          ['control/a.ts', `export const token = "x ${gitleaksAllow}";\n`, 1],
          ['control/a.ts', `export const token = \`x ${gitleaksAllow}\`;\n`, 1],
          ['control/a.js', `export const pattern = /${gitleaksAllow}/u;\n`, 1],
          ['control/a.js', `export {};\n${gitleaksAllow};\n`, 2],
        ];
        for (const [file, source, line] of inputs) {
          expect(directivesIn(file, source), `${file}: ${source}`).toEqual([
            { line, suppressionDirective: gitleaksAllow },
          ]);
        }
      });

      it('names a marker inside a comment that opens with another directive as its own suppression after that directive', () => {
        const inputs: [string, string, string][] = [
          [
            'control/settings.yaml',
            `a: 1 # yamllint disable-line rule:truthy ${gitleaksAllow}\n`,
            'yamllint disable',
          ],
          [
            'control/settings.toml',
            `a = 1 # yamllint disable-line rule:truthy ${gitleaksAllow}\n`,
            'yamllint disable',
          ],
          [
            'control/a.ts',
            `x(); // eslint-disable-line no-console ${gitleaksAllow}\n`,
            'eslint-disable-line',
          ],
          ['control/a.ts', `/* eslint-disable ${gitleaksAllow} */\nexport {};\n`, 'eslint-disable'],
        ];
        for (const [file, source, directive] of inputs) {
          expect(directivesIn(file, source), `${file}: ${source}`).toEqual([
            { line: 1, suppressionDirective: directive },
            { line: 1, suppressionDirective: gitleaksAllow },
          ]);
        }
      });

      it('names a marker in a displaced shebang line as a suppression beside the shebang finding', () => {
        expect(
          directivesIn('control/run.json', `#!/usr/bin/env node ${gitleaksAllow}\n{}\n`),
        ).toEqual([
          { line: 1, suppressionDirective: undefined },
          { line: 1, suppressionDirective: gitleaksAllow },
        ]);
      });

      it('still names every marker in a file that fails closed for syntax, size or a missing parser, after the finding that fails it', () => {
        const inputs: [string, string, (number | undefined)[]][] = [
          ['control/settings.yaml', `token: "x ${gitleaksAllow}"\ntoken: duplicate\n`, [2, 1]],
          ['control/settings.yaml', `# ${gitleaksAllow}\nname: a\nname: b\n`, [3, 1]],
          ['control/settings.toml', `token = "x ${gitleaksAllow}"\nb = "unterminated\n`, [2, 1]],
          [
            'control/settings.toml',
            `a = ${'['.repeat(20_000)}${']'.repeat(20_000)}\nb = "${gitleaksAllow}"\n`,
            [undefined, 2],
          ],
          [
            'control/broken.ts',
            `export const a = "${gitleaksAllow}";\nexport const b = "unterminated`,
            [2, 1],
          ],
          ['control/broken.json', `{"a": "${gitleaksAllow}"\n"b": 1}`, [2, 1]],
          [
            'control/records.jsonl',
            `{"a":"${gitleaksAllow}"}\n${'{"b":1}\n'.repeat(150_000)}`,
            [undefined, 1],
          ],
          ['control/style.scss', `a { content: "${gitleaksAllow}" }\n`, [undefined, 1]],
          ['control/run.sh', `echo "unterminated ${gitleaksAllow}\n`, [2, 1]],
        ];
        for (const [file, source, [failureLine, markerLine]] of inputs) {
          expect(directivesIn(file, source), `${file}: ${source.slice(0, 40)}`).toEqual([
            { line: failureLine, suppressionDirective: undefined },
            { line: markerLine, suppressionDirective: gitleaksAllow },
          ]);
        }
      });

      it('does not name text that gitleaks does not honor as its marker', () => {
        const inputs: [string, string][] = [
          ['control/settings.yaml', 'token: "GITLEAKS:ALLOW"\n'],
          ['control/settings.toml', 'token = "gitleaks: allow"\n'],
          ['control/a.ts', "export const token = 'gitleaks' + ':allow';\n"],
        ];
        for (const [file, source] of inputs) {
          expect(directivesIn(file, source), `${file}: ${source}`).toEqual([]);
        }
      });

      it('names the line, column and compliant path of a marker outside a comment and counts it only as a suppression', () => {
        const file = 'control/settings.yaml';
        expect(
          scanAuthoredFileFindings({ file, source: `a: 1\ntoken: "x ${gitleaksAllow}"\n` }),
        ).toEqual([
          {
            file,
            line: 2,
            message: `${file}:2:11: ${removeMarker}.`,
            compliantPath: removeMarker,
            suppressionDirective: gitleaksAllow,
            suppressionOnly: true,
          },
        ]);
      });

      const assignments: readonly (readonly [string, string])[] = [
        ['control/settings.yaml', 'token: '],
        ['control/settings.toml', 'token = '],
      ];

      it('names a marker in a YAML or TOML string and the comment beside it on the same line as separate findings in line order', () => {
        for (const [file, assignment] of assignments) {
          expect(directivesIn(file, `${assignment}"x ${gitleaksAllow}" # reason\n`), file).toEqual([
            { line: 1, suppressionDirective: gitleaksAllow },
            { line: 1, suppressionDirective: undefined },
          ]);
          expect(
            directivesIn(file, `${assignment}"x ${gitleaksAllow}" # fixture ${gitleaksAllow}\n`),
            file,
          ).toEqual([
            { line: 1, suppressionDirective: gitleaksAllow },
            { line: 1, suppressionDirective: gitleaksAllow },
          ]);
        }
      });

      it('counts markers inside a gitleaks allow comment only through that one comment finding', () => {
        for (const [file, assignment] of assignments) {
          expect(
            directivesIn(file, `${assignment}"x" # fixture ${gitleaksAllow} ${gitleaksAllow}\n`),
            file,
          ).toEqual([{ line: 1, suppressionDirective: gitleaksAllow }]);
        }
      });
    });

    it('names directives in JSON comments as suppressions', () => {
      expect(
        directivesIn(
          'control/settings.jsonc',
          '{\n  // prettier-ignore\n  "a": "// eslint-disable"\n}',
        ),
      ).toEqual([{ line: 2, suppressionDirective: 'prettier-ignore' }]);
    });
  });

  describe('located scan findings', () => {
    function locatedFinding(
      file: string,
      source: string,
    ): { line: number | undefined; compliantPath: string }[] {
      return scanAuthoredFileFindings({ file, source }).map(
        (finding: ReturnType<typeof scanAuthoredFileFindings>[number]) => ({
          line: finding.line,
          compliantPath: finding.compliantPath,
        }),
      );
    }

    it('names the line of a syntax error that keeps the scan from proving zero comments', () => {
      expect(
        locatedFinding('control/broken.ts', 'export const a = 1;\nexport const b = "unterminated'),
      ).toEqual([
        { line: 2, compliantPath: 'fix the syntax so the parser can prove zero comments' },
      ]);
    });

    it('names a compliant path for every kind of scan finding', () => {
      const inputs: readonly (readonly [string, string, string])[] = [
        [
          'control/a.ts',
          '// reason\nexport {};\n',
          'remove the comment or suppression; preserve required reasoning in names, types, tests, or policy documents',
        ],
        [
          'control/main.rs',
          'fn main() {}\n',
          'add a rust format-aware parser in check-authored-files.ts and its contract tests before this file can enter the checked scope',
        ],
        [
          'control/settings.yaml',
          'name: check\nname: duplicate\n',
          'fix the syntax so the parser can prove zero comments',
        ],
        [
          'control/broken.json',
          '{"a":1} trailing',
          'fix the syntax so the parser can prove zero comments',
        ],
        [
          'control/records.jsonl',
          '{"a":1}\nnot json\n',
          'fix the syntax so the parser can prove zero comments',
        ],
        ['control/records.jsonl', '', 'fix the syntax so the parser can prove zero comments'],
        [
          'control/records.jsonl',
          '{"a":1}\n'.repeat(100_001),
          'split the JSONL data so each file and record stays within the scan limits',
        ],
        [
          'control/run.json',
          '#!/usr/bin/env node\n{}',
          'move the interpreter directive to byte zero of a JS or TS file, or remove it',
        ],
        [
          'control/settings.yaml',
          `token: "x ${['gitleaks', 'allow'].join(':')}"\n`,
          'remove the gitleaks allow marker; list a synthetic fixture in scripts/security/secret-path-policy.json instead',
        ],
      ];
      for (const [file, source, compliantPath] of inputs) {
        expect(
          locatedFinding(file, source).map((finding) => finding.compliantPath),
          `${file}: ${source.slice(0, 40)}`,
        ).toContain(compliantPath);
      }
    });
  });

  it('reports malformed JSON without traversing an invalid syntax tree', () => {
    expect(() =>
      scanAuthoredFile({ file: 'control/broken.json', source: '{"a":1} trailing' }),
    ).not.toThrow();
    expect(scanAuthoredFile({ file: 'control/broken.json', source: '{"a":1} trailing' })).toEqual(
      matching.arrayContaining([matching.stringContaining('invalid syntax')]),
    );
  });
});

describe('Text encoding of scanned files', () => {
  const saveAsUtf8 = 'save the file as UTF-8 text with no NUL characters';
  const notUtf8 = (file: string) =>
    `${file}: cannot prove zero comments in bytes that are not UTF-8 text, such as a UTF-16 file. Fix: ${saveAsUtf8}.`;
  const holdsNul = (file: string, line: number, column: number) =>
    `${file}:${line}:${column}: cannot prove zero comments in a file that holds a NUL character, as UTF-16 text read as UTF-8 does. Fix: ${saveAsUtf8}.`;
  const utf16le = (text: string) => Buffer.from(text, 'utf16le');
  const utf16WithByteOrderMarks = (text: string) => [
    Buffer.concat([Buffer.from([0xff, 0xfe]), utf16le(text)]),
    Buffer.concat([Buffer.from([0xfe, 0xff]), utf16le(text).swap16()]),
  ];
  const stylesheet = 'docs/src/styles/docs.css';
  const script = 'scripts/security/scan.sh';

  it('refuses a CSS or shell file saved as UTF-16 instead of scanning it for comments', () => {
    const sources = [
      [stylesheet, 'a{color:red}\n/* hidden */\n'],
      [script, 'echo hi\n# hidden\n'],
    ] as const;
    for (const [file, text] of sources) {
      for (const bytes of utf16WithByteOrderMarks(text)) {
        expect(check({ [file]: bytes }).failures, bytes.subarray(0, 2).toString('hex')).toEqual([
          notUtf8(file),
        ]);
      }
      expect(check({ [file]: utf16le(text) }).failures, 'no byte order mark').toEqual([
        holdsNul(file, 1, 2),
      ]);
    }
  });

  it('refuses CSS or shell text that holds a NUL character and names where the first one is', () => {
    const cases = [
      [stylesheet, 'a{color:red}\nb{}\0/* hidden */\n', 2, 4],
      [script, 'echo hi\necho\0# hidden\n', 2, 5],
      [script, 'e\0c\0h\0o\0\n\0#\0 \0h\0i\0\n\0', 1, 2],
    ] as const;
    for (const [file, source, line, column] of cases) {
      expect(scanAuthoredFileFindings({ file, source }), JSON.stringify(source)).toEqual([
        {
          file,
          line,
          message: holdsNul(file, line, column),
          compliantPath: saveAsUtf8,
          notText: true,
        },
      ]);
    }
  });

  it('refuses UTF-16 bytes in every format the inventory gives a comment scanner, so no scanner reads them as UTF-8', () => {
    const scanned = authoredFormats.filter((format) => format.scanner !== 'unsupported');
    expect(scanned.length).toBeGreaterThan(0);
    for (const format of scanned) {
      const file = format.names[0] ?? `control/sample${format.extensions[0] ?? ''}`;
      expect(classifyAuthoredFile(file).format, file).toBe(format.name);
      for (const bytes of utf16WithByteOrderMarks('x\n')) {
        expect(check({ [file]: bytes }).failures, file).toEqual([notUtf8(file)]);
      }
    }
  });

  it('names the missing parser, not the encoding, for a UTF-16 or NUL-bearing file in a format with no comment scanner', () => {
    const file = 'control/main.rs';
    const addParser = `${file}: no safe comment/suppression parser for rust; add a rust format-aware parser in check-authored-files.ts and its contract tests before this file can enter the checked scope.`;
    for (const bytes of [...utf16WithByteOrderMarks('fn main() {}\n'), utf16le('fn main() {}\n')]) {
      expect(check({ [file]: bytes }).failures, bytes.subarray(0, 2).toString('hex')).toEqual([
        addParser,
      ]);
    }
  });

  it('scans UTF-8 bytes that start with a byte order mark and counts the mark as column 1', () => {
    const file = 'control/settings.toml';
    expect(
      check({ [file]: Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from('# c\na = "\u00e9"\n')]) })
        .failures,
    ).toEqual([
      `${file}:1:2: remove the comment or suppression; preserve required reasoning in names, types, tests, or policy documents.`,
    ]);
  });
});

describe('Markdown placement', () => {
  const policy = {
    extensions: ['.md', '.markdown', '.mdx', '.mdc'],
    allowedFiles: ['AGENTS.md', 'README.md', '.github/PULL_REQUEST_TEMPLATE.md'],
    allowedRoots: ['docs', '.agents/skills'],
    packageReadmeName: 'README.md',
  };
  const placement = (files: string[]) => checkMarkdownPlacement({ files, policy });

  it('rejects markdown at the root and says where plans and notes belong', () => {
    expect(placement(['NOTES.md', 'CONTEXT.md', 'ENGINEERING.md'])).toEqual([
      'NOTES.md: markdown outside the kept documentation files and roots; keep plans, notes, status reports and handoffs outside the repository; put documentation under docs or .agents/skills, or in a package README.md.',
      matching.stringMatching(/^CONTEXT\.md: markdown outside /u),
      matching.stringMatching(/^ENGINEERING\.md: markdown outside /u),
    ]);
  });

  it('rejects tracked markdown in any other directory, including agent folders', () => {
    expect(
      placement([
        'tools/plan.md',
        'legacy-runtime/NOTES.md',
        '.claude/agents/Explore.md',
        '.cursor/rules/a.mdc',
        'internal/docs/adr.md',
      ]),
    ).toEqual([
      matching.stringMatching(/^tools\/plan\.md: markdown outside/u),
      matching.stringMatching(/^legacy-runtime\/NOTES\.md: markdown outside/u),
      matching.stringMatching(/^\.claude\/agents\/Explore\.md: markdown outside/u),
      matching.stringMatching(/^\.cursor\/rules\/a\.mdc: markdown outside/u),
      matching.stringMatching(/^internal\/docs\/adr\.md: markdown outside/u),
    ]);
  });

  it('treats every markdown extension in any letter case as markdown', () => {
    expect(placement(['control/HANDOFF.MD', 'scripts/status.markdown', 'sdk/notes.mdx'])).toEqual([
      matching.stringMatching(/^control\/HANDOFF\.MD: /u),
      matching.stringMatching(/^scripts\/status\.markdown: /u),
      matching.stringMatching(/^sdk\/notes\.mdx: /u),
    ]);
  });

  it('accepts the kept files and files under the allowed roots', () => {
    expect(
      placement([
        'AGENTS.md',
        'README.md',
        '.github/PULL_REQUEST_TEMPLATE.md',
        'docs/guide/new-page.md',
        '.agents/skills/new-skill/SKILL.md',
      ]),
    ).toEqual([]);
  });

  it('accepts a README beside a package manifest but not in a plain directory', () => {
    expect(
      placement(['sdk/core/package.json', 'sdk/core/README.md', 'scripts/ci/README.md']),
    ).toEqual([matching.stringMatching(/^scripts\/ci\/README\.md: /u)]);
  });

  it('leaves vendored and generated markdown to their own rules', () => {
    expect(
      placement([
        '.agents/docs/harness/claude-code.md',
        '.agents/third-party/caldoai-skills/README.md',
        'apps/local-runtime/.generated/report.md',
      ]),
    ).toEqual([]);
  });

  it('ignores files that are not markdown', () => {
    expect(placement(['control/payment.ts', 'scripts/data.json'])).toEqual([]);
  });
});
