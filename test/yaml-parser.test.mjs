import test from 'node:test';
import assert from 'node:assert/strict';
import { parseYaml, parseScalar, stripInlineComment, YamlParseError } from '../src/yaml-parser.mjs';

test('stripInlineComment preserves # inside single/double quotes and GHA expressions', () => {
  assert.equal(stripInlineComment('name: CI # workflow comment'), 'name: CI');
  assert.equal(stripInlineComment("tag: 'v1#beta' # trailing"), "tag: 'v1#beta'");
  assert.equal(stripInlineComment('msg: "issue #42" # comment'), 'msg: "issue #42"');
  assert.equal(stripInlineComment('val: ${{ inputs.foo }} # expr'), 'val: ${{ inputs.foo }}');
  assert.equal(stripInlineComment('uses: org/act@sha # v1'), 'uses: org/act@sha');
});

test('parseScalar parses primitives, quotes, flow arrays, and flow objects', () => {
  assert.equal(parseScalar('true'), true);
  assert.equal(parseScalar('false'), false);
  assert.equal(parseScalar('null'), null);
  assert.equal(parseScalar('~'), null);
  assert.equal(parseScalar('42'), 42);
  assert.equal(parseScalar('3.14'), 3.14);
  assert.equal(parseScalar("'3.10'"), '3.10');
  assert.equal(parseScalar('"hello\\nworld"'), 'hello\nworld');
  assert.deepEqual(parseScalar('[ubuntu-latest, macos-14, windows-latest]'), [
    'ubuntu-latest',
    'macos-14',
    'windows-latest',
  ]);
  assert.deepEqual(parseScalar('{ os: ubuntu-latest, node: 22 }'), {
    os: 'ubuntu-latest',
    node: 22,
  });
});

test('parseYaml parses complex multi-line GitHub Actions workflows with line tracking', () => {
  const yaml = `
name: Complex Workflow
on:
  push:
    branches:
    - main
    - release
  pull_request:
  workflow_dispatch:

concurrency:
  group: \${{ github.workflow }}-\${{ github.ref }}
  cancel-in-progress: true

jobs:
  build:
    runs-on: \${{ matrix.os }}
    timeout-minutes: 20
    strategy:
      matrix:
        os: [ubuntu-latest, macos-14]
        include:
          - os: ubuntu-latest
            experimental: false
    steps:
      - name: Checkout
        uses: actions/checkout@v4
      - name: Multiline script
        run: |
          echo "line 1"
          echo "line 2 # not a comment"
      - name: Folded script
        run: >-
          npm ci &&
          npm test
`;

  const { data, lineMap, blockRanges } = parseYaml(yaml);

  assert.equal(data.name, 'Complex Workflow');
  // Key "on" must stay string "on" (not YAML 1.1 boolean true)
  assert.deepEqual(data.on.push.branches, ['main', 'release']);
  assert.equal(data.on.pull_request, null);
  assert.equal(data.concurrency['cancel-in-progress'], true);
  assert.equal(data.jobs.build['timeout-minutes'], 20);
  assert.deepEqual(data.jobs.build.strategy.matrix.os, ['ubuntu-latest', 'macos-14']);
  assert.equal(data.jobs.build.strategy.matrix.include[0].experimental, false);
  assert.equal(data.jobs.build.steps.length, 3);
  assert.match(data.jobs.build.steps[1].run, /line 1"\necho "line 2 # not a comment"/);
  assert.equal(data.jobs.build.steps[2].run, 'npm ci && npm test');

  // Exact 1-indexed line tracking
  assert.equal(lineMap.get('name'), 2);
  assert.equal(lineMap.get('on'), 3);
  assert.equal(lineMap.get('concurrency.cancel-in-progress'), 13);
  assert.equal(lineMap.get('jobs.build.timeout-minutes'), 18);
  assert.equal(lineMap.get('jobs.build.steps[0].uses'), 27);
  assert.ok(blockRanges.get('on').endLine >= 9);
});

test('parseYaml handles multiline flow arrays and throws YamlParseError on invalid input', () => {
  const yaml = `
on: [
  push,
  pull_request
]
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`;
  const { data } = parseYaml(yaml);
  assert.deepEqual(data.on, ['push', 'pull_request']);
  assert.equal(data.jobs.lint.steps[0].run, 'echo ok');

  assert.throws(() => parseYaml(12345), YamlParseError);
});

test('action.yml parses cleanly as a valid GitHub Marketplace node20 action manifest', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const actionPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../action.yml');
  const { data } = parseYaml(fs.readFileSync(actionPath, 'utf8'));

  assert.ok(typeof data.name === 'string' && data.name.length > 0);
  assert.ok(typeof data.description === 'string' && data.description.length > 0);
  assert.equal(data.branding.icon, 'shield');
  assert.equal(data.branding.color, 'green');
  assert.equal(data.runs.using, 'node20');
  assert.equal(data.runs.main, 'src/action.mjs');
  assert.ok(data.inputs['max-monthly-spend']);
  assert.ok(data.inputs['max-monthly-waste']);
  assert.ok(data.outputs['monthly-waste']);
  assert.ok(data.outputs['circuit-breaker-tripped']);
});
