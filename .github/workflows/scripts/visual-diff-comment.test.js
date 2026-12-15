'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const script = path.join(__dirname, 'visual-diff-comment.js');
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('data')]);

test('renders before, after and diff in light-then-dark rows', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'visual-diff-comment-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const screenshots = path.join(root, 'screenshots');
  for (const directory of ['baseline', 'current', 'diff']) {
    fs.mkdirSync(path.join(screenshots, directory), { recursive: true });
  }

  const comparisons = ['dark', 'light'].map((theme) => {
    const name = `sample.${theme}.png`;
    for (const directory of ['baseline', 'current']) {
      fs.writeFileSync(path.join(screenshots, directory, name), PNG);
    }
    const diff = `sample.${theme}.diff.png`;
    fs.writeFileSync(path.join(screenshots, 'diff', diff), PNG);
    return {
      view: 'sample',
      theme,
      status: 'changed',
      baseline: name,
      current: name,
      diff,
      changedPixels: 10,
      changedPercent: 1,
    };
  });
  const report = path.join(root, 'report.json');
  fs.writeFileSync(report, JSON.stringify({ comparisons }));

  execFileSync(process.execPath, [
    script,
    '--report', 'report.json',
    '--screenshots', 'screenshots',
    '--out-dir', 'output',
  ], { cwd: root });

  const comment = fs.readFileSync(path.join(root, 'output', 'comment.md'), 'utf8');
  const rows = comment.split('\n').filter((line) => line.startsWith('| **sample**'));
  assert.match(comment, /\| Name \| Before \| After \| Diff \|/);
  assert.equal(rows.length, 2);
  assert.ok(rows[0].includes('(light mode)'));
  assert.ok(rows[0].includes('![Before: sample light](screenshots/baseline/sample.light.png)'));
  assert.ok(rows[0].includes('![After: sample light](screenshots/current/sample.light.png)'));
  assert.ok(rows[0].includes('![Diff: sample light](screenshots/diff/sample.light.diff.png)'));
  assert.ok(rows[1].includes('(dark mode)'));
  assert.ok(rows[1].includes('![Before: sample dark](screenshots/baseline/sample.dark.png)'));
  assert.ok(rows[1].includes('![After: sample dark](screenshots/current/sample.dark.png)'));
  assert.ok(rows[1].includes('![Diff: sample dark](screenshots/diff/sample.dark.diff.png)'));
  assert.doesNotMatch(comment, /<details>/);
});

test('artifact contents are untrusted: non-PNG, oversized and unusable inputs are not attached', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'visual-diff-comment-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const screenshots = path.join(root, 'screenshots');
  for (const directory of ['baseline', 'current', 'diff']) {
    fs.mkdirSync(path.join(screenshots, directory), { recursive: true });
  }
  // "fake" carries a .png name but not PNG bytes; "good" is a real PNG.
  for (const [name, bytes] of [['fake.png', Buffer.from('<script>')], ['good.png', PNG]]) {
    for (const directory of ['baseline', 'current', 'diff']) {
      fs.writeFileSync(path.join(screenshots, directory, name), bytes);
    }
  }
  // A real PNG header followed by padding past the size bound.
  for (const directory of ['baseline', 'current', 'diff']) {
    fs.writeFileSync(path.join(screenshots, directory, 'big.png'), Buffer.concat([PNG, Buffer.alloc(10 * 1024 * 1024)]));
  }
  const row = (view, file) => ({
    view, theme: 'light', status: 'changed', baseline: file, current: file, diff: file,
    changedPixels: 1, changedPercent: 1,
  });
  fs.writeFileSync(path.join(root, 'report.json'), JSON.stringify({ comparisons: [row('fake', 'fake.png'), row('big', 'big.png'), row('good', 'good.png')] }));
  const run = (report) => execFileSync(process.execPath, [
    script, '--report', report, '--screenshots', 'screenshots', '--out-dir', 'output',
  ], { cwd: root, encoding: 'utf8' });

  run('report.json');
  const attachments = fs.readFileSync(path.join(root, 'output', 'attachments.txt'), 'utf8');
  assert.ok(attachments.includes('good.png'));
  assert.ok(!attachments.includes('fake.png'));
  assert.ok(!attachments.includes('big.png'), 'a PNG over the size bound must be omitted');

  // An oversized report is treated like a missing one, not parsed.
  fs.writeFileSync(path.join(root, 'huge.json'), ' '.repeat(2 * 1024 * 1024 + 1));
  assert.match(run('huge.json'), /unusable/);
  // So is one that is not JSON.
  fs.writeFileSync(path.join(root, 'bad.json'), 'not json');
  assert.match(run('bad.json'), /unusable/);
});

test('--notice writes a marker-first replacement for a stale comment', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'visual-diff-comment-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const kind of ['skipped', 'no-report']) {
    execFileSync(process.execPath, [
      script, '--notice', kind, '--out-dir', 'output', '--run-url', 'https://github.com/o/r/actions/runs/1',
    ], { cwd: root });
    const body = fs.readFileSync(path.join(root, 'output', 'comment-plain.md'), 'utf8');
    assert.ok(body.startsWith('<!-- visual-view-diff -->\n'), 'marker must stay the first line');
    assert.match(body, /no longer apply/);
    assert.match(body, /\(https:\/\/github\.com\/o\/r\/actions\/runs\/1\)/);
  }
  assert.throws(() => execFileSync(process.execPath, [script, '--notice', 'bogus'], { cwd: root, stdio: 'pipe' }));
});

/** The run that motivated this: 33 renders of `wrapped` timed out, 19 on the baseline and 14 on the current side. */
function wrappedFailures() {
  const reason = (n) => `State 'slide${n}' could not be reached (click .segment[data-slide="${n}"]: could not click: locator.click: Timeout 2000ms exceeded.).`;
  const failures = [];
  for (let i = 0; i < 33; i++) {
    failures.push({ side: i < 19 ? 'baseline' : 'current', view: 'wrapped', state: `slide${i % 6}`, theme: i % 2 ? 'light' : 'dark', reason: reason(i % 6 + 1) });
  }
  return {
    baseline: { failed: 19, total: 176 },
    current: { failed: 14, total: 176 },
    failures,
  };
}

function runComment(root, report) {
  fs.writeFileSync(path.join(root, 'report.json'), JSON.stringify(report));
  const out = path.join(root, 'github-output.txt');
  fs.writeFileSync(out, '');
  execFileSync(process.execPath, [
    script, '--report', 'report.json', '--screenshots', 'screenshots', '--out-dir', 'output',
    '--run-url', 'https://github.com/o/r/actions/runs/1', '--base', 'abcdef0123456789',
  ], { cwd: root, env: { ...process.env, GITHUB_OUTPUT: out } });
  return {
    comment: fs.readFileSync(path.join(root, 'output', 'comment.md'), 'utf8'),
    plain: fs.readFileSync(path.join(root, 'output', 'comment-plain.md'), 'utf8'),
    outputs: fs.readFileSync(out, 'utf8'),
  };
}

test('failed webview renders put a warning on top and never print the all-clear', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'visual-diff-comment-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // What the badge and desktop steps left behind: 41 identical screenshots next to the record.
  const comparisons = Array.from({ length: 41 }, (_, i) => ({
    view: i < 9 ? 'badge-home' : 'desktop-chart', state: `s${i}`, theme: 'dark', status: 'unchanged',
  }));
  const { comment, plain, outputs } = runComment(root, { comparisons, renderFailures: wrappedFailures() });
  for (const body of [comment, plain]) {
    assert.ok(body.startsWith('<!-- visual-view-diff -->\n## 📸 Webview screenshots\n\n> [!WARNING]\n'), 'marker first, warning right under the heading');
    assert.match(body, /could not be compared on this push: 33 renders failed \(19 baseline, 14 current\)/);
    assert.match(body, /Most common reason: click timed out after 2000 ms \(33 of 33\)/);
    assert.match(body, /Affected views: `wrapped` \(33\)/);
    assert.match(body, /\[workflow run\]\(https:\/\/github\.com\/o\/r\/actions\/runs\/1\)/);
    assert.doesNotMatch(body, /No visual changes/);
    assert.match(body, /The 41 screenshots that could be compared are pixel-identical/);
  }
  // A comment is due even though nothing visually changed, and it replaces an earlier one.
  assert.match(outputs, /has_report=true/);
  assert.match(outputs, /has_changes=true/);
});

test('without a render-failure record the all-clear is unchanged', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'visual-diff-comment-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const comparisons = [{ view: 'badge-home', theme: 'dark', status: 'unchanged' }];
  for (const renderFailures of [undefined, {}, { baseline: { failed: 0, total: 5 }, current: { failed: 0 }, failures: [] }, 'oops', 7]) {
    const { comment, outputs } = runComment(root, { comparisons, renderFailures });
    assert.match(comment, /No visual changes: all 1 view screenshots are pixel-identical/);
    assert.doesNotMatch(comment, /WARNING/);
    assert.match(outputs, /has_changes=false/);
  }
});

test('a render that died without a render report is still announced', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'visual-diff-comment-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { comment } = runComment(root, {
    comparisons: [],
    renderFailures: { baseline: { failed: 0, total: 0, error: 'Rendering the baseline views failed (exit code 1).' }, current: { failed: 0, total: 0 }, failures: [] },
  });
  assert.match(comment, /the render did not finish/);
  assert.match(comment, /The baseline render stopped: Rendering the baseline views failed exit code 1/);
  assert.match(comment, /No screenshots could be compared\./);
  assert.doesNotMatch(comment, /No visual changes/);
});

test('the render-failure record is untrusted: hostile text, ids and counts are made inert', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'visual-diff-comment-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const hostile = '<img src=x onerror=1> [click](http://evil.example) @maintainer `rm -rf` | <!-- visual-view-diff --> ![x](y)\n> [!NOTE] ' + 'A'.repeat(1000);
  const failures = Array.from({ length: 500 }, (_, i) => ({
    side: 'neither', view: `v${i % 40}<script>`, state: '../x|y', theme: 'neon', reason: hostile,
  }));
  const { comment, plain } = runComment(root, {
    comparisons: [],
    renderFailures: {
      baseline: { failed: 1e12, total: 'lots', error: hostile },
      current: { failed: -5, total: 1 },
      failures,
      extra: '<script>',
    },
  });
  for (const body of [comment, plain]) {
    assert.equal(body.split('<!-- visual-view-diff -->').length, 2, 'only our own marker, and only once');
    assert.ok(!/[<>]/.test(body.replace(/<!-- visual-view-diff -->|<sub>|<\/sub>/g, '').replace(/^> ?/gm, '')), 'no markup survives');
    assert.ok(!/https?:\/\/evil/.test(body), 'no attacker link, not even a bare URL GitHub would autolink');
    assert.ok(!body.includes('@maintainer'), 'no mention');
    assert.ok(!body.includes('rm -rf`'), 'no backtick code from the reason');
    assert.ok(!body.includes('![x]'), 'no image from the reason');
    assert.doesNotMatch(body, /^> \[!NOTE\]/m, 'a reason cannot start a new alert');
    assert.ok(!body.includes('neon') && !body.includes('../x'));
    assert.ok(body.length < 6000, `bounded: ${body.length}`);
    assert.match(body, /1000000 renders failed \(1000000 baseline, 0 current\)/, 'counts are clamped, not echoed');
    assert.ok((body.match(/^> Affected views:.*$/m) || [''])[0].split('`').length <= 22, 'at most ten views are named');
  }
});

test('review fixes: object-valued ids, distinct reasons, sampled lists and stage errors', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'visual-diff-comment-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // Ids that are objects without toString must not crash the renderer.
  const weird = Object.create(null);
  const rows = [
    { side: 'baseline', view: 'bundle1', state: null, theme: 'dark', reason: 'Missing bundle view1.js' },
    { side: 'baseline', view: 'bundle2', state: null, theme: 'dark', reason: 'Missing bundle view2.js' },
    { side: 'baseline', view: 'bundle2', state: null, theme: 'dark', reason: 'Missing bundle view2.js' },
    { side: 'current', view: weird, state: weird, theme: 'dark', reason: weird },
  ];
  const { comment } = runComment(root, {
    comparisons: [{ view: {}, status: 'unchanged', theme: 'dark' }],
    renderFailures: { baseline: { failed: 3, total: 9 }, current: { failed: 40, total: 9 }, failures: rows },
  });
  assert.match(comment, /Most common reason: Missing bundle view2\.js \(2 of the 3 listed\)/);
  assert.match(comment, /counts are from the first 3 of 43 failures/);
  assert.match(comment, /43 renders failed/);

  const stopped = runComment(root, {
    comparisons: [],
    renderFailures: { baseline: { failed: 0, total: 0 }, current: { failed: 0, total: 0 }, failures: [], error: 'git worktree add failed' },
  });
  assert.match(stopped.comment, /the render did not finish/);
  assert.match(stopped.comment, /The visual diff stopped: git worktree add failed/);
  assert.doesNotMatch(stopped.comment, /0 renders failed/);
});
