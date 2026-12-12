// The artifact, never a test-only entry point to the runner. A plan crosses browser, disk, CLI
// and another tab. Compare the numeric report, not just the text rounded for display.
import assert from 'node:assert/strict';
import { reloadTab } from './native-reload.mjs';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import path from 'node:path';

async function save(page, selector, name) {
  const [file] = await Promise.all([page.waitForEvent('download'), page.locator(selector).click()]);
  assert.equal(file.suggestedFilename(), name);
  return JSON.parse(readFileSync(await file.path(), 'utf8'));
}
const planOf = (page) => save(page, '#rv-export', 'review.json');
const more = async (page) => {
  if (!(await page.locator('#rv-cli').isVisible())) await page.locator('#rv-more').click();
};
const reportOf = async (page) => {
  await more(page);
  return save(page, '#rv-report', 'review-report.json');
};
const loadPlan = (page, doc) =>
  page
    .locator('#rv-file')
    .setInputFiles({ name: 'review.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(doc)) });
const verdict = (page, v) => page.locator('[data-verdict="' + v + '"]').waitFor({ timeout: 60000 });
async function begin(page) {
  await page.locator('#review').click();
  await page.locator('#dlg-review').waitFor();
}
async function checkLabels(page) {
  const choices = page.locator('select[data-metric]').first();
  assert.deepEqual(await choices.evaluate((s) => [...s.options].filter((o) => o.text === o.value).map((o) => o.value)), []);
}
async function close(page) {
  await page.keyboard.press('Escape');
  await page.locator('#dlg-review').waitFor({ state: 'hidden' });
  await page.waitForFunction(() => !document.querySelector('#rv-form'));
}
const board = (page) => page.evaluate(() => ({ graph: window.__drylay.G, t: window.__drylay.sim.t }));
function cli(repo, args, status) {
  const r = spawnSync(process.execPath, [path.join(repo, 'cli.js'), 'review', ...args], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, DRYLAY_LANG: 'en' },
  });
  assert.equal(r.status, status, r.stderr + String(r.stdout).slice(0, 300));
  return JSON.parse(r.stdout);
}
const customLoads = async (page) => {
  if (!(await page.locator('#rv-loads').isVisible())) await page.locator('#rv-custom summary').click();
};
const fast = async (page) => {
  await customLoads(page);
  await page.locator('#rv-stress').fill('');
  await page.locator('#rv-loads').fill('1');
  await page.locator('#rv-window summary').click();
  await page.locator('#rv-seeds').fill('1');
  await page.locator('#rv-duration').fill('30');
};

export const checks = [
  {
    name: 'review events count completed work, not cancellation, restoration, previews or refused copies',
    async run({ open }) {
      const { page } = await open({
        init: () => {
          window.goals = [];
          for (const event of ['open', 'complete', 'share'])
            window.addEventListener('drylay:review-' + event, (e) => window.goals.push([event, e.detail]));
          Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => {
            if (!window.acceptCopy) throw new Error('denied');
          } } });
        },
      });
      const goals = () => page.evaluate(() => window.goals);
      await begin(page);
      assert.deepEqual(await goals(), [['open', null]]);
      await page.evaluate(() => {
        document.querySelector('#rv-run').click();
        document.querySelector('#rv-cancel').click();
      });
      await fast(page);
      await page.locator('#rv-mode').click();
      await page.locator('#rv-slo').fill('arr>=0');
      await page.locator('#rv-run').click();
      await verdict(page, 'pass');
      await close(page);
      await begin(page);
      await verdict(page, 'pass');
      const done = [['open', null], ['complete', { verdict: 'pass', preset: 'grow' }], ['open', null]];
      assert.deepEqual(await goals(), done);
      await page.locator('#rv-markdown').click();
      await page.locator('#rv-copy-value').waitFor();
      assert.deepEqual(await goals(), done, 'denied copy is just a preview');
      await page.evaluate(() => { window.acceptCopy = true; });
      await page.locator('#rv-copy-button').click();
      done.push(['share', { kind: 'markdown' }]);
      await more(page);
      await page.locator('#rv-cli').click();
      await page.locator('#rv-copy-button').click();
      await reportOf(page);
      await page.evaluate(() => document.addEventListener('click', function block(e) {
        if (e.target.download === 'review.json') { e.preventDefault(); document.removeEventListener('click', block); }
      }));
      await page.locator('#rv-export').click();
      assert.deepEqual(await goals(), done, 'CLI, raw report and blocked plan are not shares');
      await planOf(page);
      done.push(['share', { kind: 'plan' }]);
      await more(page);
      await page.locator('#rv-link').click();
      await page.waitForFunction(() => document.querySelector('#rv-copy-value').value.includes('#s=1'));
      assert.deepEqual(await goals(), done, 'link creation alone does not count');
      await page.locator('#rv-copy-button').click();
      assert.deepEqual(await goals(), [...done, ['share', { kind: 'link' }]]);
    },
  },
  {
    name: 'a direct LLM gets a router and one call per request when adding a replica',
    async run({ open, repo }) {
      const { page } = await open({
        hash: '?case=inferencex-glm5-decode&lang=ru',
        init: () => Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (s) => { window.note = s; } } }),
      });
      const before = await board(page);
      await begin(page);
      const plan = await planOf(page);
      const router = plan.b.nodes.find((n) => n.type === 'router');
      assert.ok(router, 'Without a router the client calls both models in sequence');
      assert.equal(router.p.strategy, 'rr');
      assert.match(await page.locator('#rv-variant option:checked').textContent(), /роутер/i);
      const args = ['cases/inferencex-glm5-decode/scenario.json', '--add-replica', '--slo', plan.run.slo];
      assert.equal(plan.a.nodes[0].trace.length, 160);
      assert.deepEqual(plan.a.nodes[0].trace, plan.b.nodes[0].trace);
      const fromCLI = cli(repo, [...args, '--json'], 0);
      await page.locator('#rv-run').click();
      await verdict(page, 'pass');
      const report = await reportOf(page);
      assert.deepEqual(report.points, fromCLI.points);
      assert.deepEqual(report.changes, fromCLI.changes);
      assert.deepEqual(report.assumptions, fromCLI.assumptions);
      await page.locator('#rv-markdown').click();
      assert.match(await page.evaluate(() => window.note), /npx @ser_no\/drylay review --spec review\.json/);
      const note = await page.evaluate(() => window.note);
      assert.ok(note.includes('model\\~2.type  ∅ → llm'));
      assert.ok(note.includes('model\\~router.calls') && note.includes('model\\~router.failover'));
      assert.equal(report.trafficMatched, true);
      assert.equal(report.basis.b, 'assumed');
      await close(page);
      assert.deepEqual((await board(page)).graph, before.graph);
    },
  },
  {
    name: 'a standby route cannot silently turn a replica test into a routing change',
    async run({ open, repo }) {
      const { a } = cli(repo, ['--demo', '--export-plan'], 0);
      const { page } = await open({ hash: '#s=1g.' + gzipSync(JSON.stringify(a)).toString('base64url') });
      const entry = page.locator('[data-review-open]');
      assert.match(await entry.textContent(), /Check A\/B under load/);
      await entry.click();
      assert.equal(await page.locator('#rv-variant').inputValue(), 'route');
      assert.equal(await page.locator('#rv-variant option[value=grow],#rv-variant option[value=shrink]').count(), 0);
      assert.equal(await page.locator('#rv-progress,[data-verdict]').count(), 0);
      assert.ok(await page.locator('#rv-run').isVisible());
    },
  },
  {
    name: 'case reviews protect service quality even when the lesson predicts a failure',
    async run({ open }) {
      const { page } = await open({ hash: '?case=agent-api-cache' });
      const presets = [
        ['agent-api-cache', 'hit>=70,okShare>=99'],
        ['agent-tight-cache', 'okShare>=99.9'],
        ['timestamp-in-prompt', 'hit>=50,okShare>=99'],
        ['replica-prefix-cache', 'hit>=50,okShare>=99'],
        ['stream-speed-limit', 'tpot95<=32,ttft95<=1.2,okShare>=99.5'],
        ['retry-storm', 'okShare>=99'],
      ];
      for (const [slug, goal] of presets) {
        if (slug !== presets[0][0]) {
          await page.goto(new URL('?case=' + slug + '&lang=ru', page.url()).href);
          await page.waitForFunction(() => window.__drylay && !document.body.inert);
        }
        await page.locator('#review').click();
        assert.equal(await page.locator('#rv-variant').inputValue(), 'case');
        const targets = await page.locator('#rv-rules .rv-rule').evaluateAll((rows) => rows.map((r) => r.dataset.original).join(','));
        assert.equal(targets, goal, slug);
        if (slug === 'agent-api-cache') {
          await fast(page);
          await page.locator('#rv-run').click();
          await page.locator('[data-verdict]').waitFor();
          assert.equal(await page.locator('[data-verdict]').getAttribute('data-verdict'), 'fail');
          assert.equal((await reportOf(page)).points[0].b.checks[0].status, 'fail');
        }
        await page.keyboard.press('Escape');
        await page.locator('#rv-form').waitFor({ state: 'detached' });
      }
    },
  },
  {
    name: 'a future review format can open its two valid diagrams but no claimed result or settings',
    async run({ open, repo }) {
      const spec = cli(repo, ['--demo', '--export-plan'], 0);
      const payload = {
        ...spec.a,
        ab: {
          graphB: spec.b,
          review: { v: 2, run: { ...spec.run, seed: 222 } },
          variant: 'b',
          setA: ['@router.strategy=rr'],
          summary: { a: { arr: 9999999 }, b: { arr: 12345678 } },
        },
      };
      const link = () => '#s=1g.' + gzipSync(JSON.stringify(payload)).toString('base64url');
      const { page } = await open({ hash: link() });
      assert.equal((await board(page)).graph.nodes.find((n) => n.id === 'r1')?.p.strategy, 'standby');
      assert.match(await page.locator('.case-card').textContent(), /settings/i);
      assert.equal(await page.locator('.case-card table').count(), 0);
      await page.locator('[data-shared-ab="b"]').click();
      assert.equal((await board(page)).graph.nodes.find((n) => n.id === 'r1').p.strategy, 'least');
      await page.locator('[data-review-open]').click();
      assert.equal(await page.locator('#rv-variant').inputValue(), 'shared');
      assert.equal(await page.locator('#rv-seed').inputValue(), '7');
      assert.equal(await page.locator('#rv-progress,[data-verdict]').count(), 0);
      assert.match(await page.locator('#rv-view').textContent(), /settings/i);
      payload.ab.graphB.nodes[0].trace = 'not-a-portable-file.jsonl';
      const { page: invalid } = await open({ hash: link() });
      assert.equal(await invalid.locator('[data-shared-ab]').count(), 0);
    },
  },
  {
    name: 'reviews finish independently of chained timers in a simulated hidden tab',
    async run({ open }) {
      const { page } = await open();
      await begin(page);
      await fast(page);
      await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', { get: () => true });
        Object.defineProperty(document, 'visibilityState', { get: () => 'hidden' });
        const timer = window.setTimeout;
        window.setTimeout = (callback, ms, ...args) =>
          timer(callback, ms === 0 && document.querySelector('#rv-progress') ? 30000 : ms, ...args);
        document.querySelector('#rv-run').click();
      });
      await page.locator('[data-verdict]').waitFor({ timeout: 8000 });
      assert.equal((await board(page)).t, 0);
    },
  },
  {
    name: 'the successful latency of a gateway rejecting almost every request carries a visible caution',
    async run({ open, repo }) {
      const spec = cli(repo, ['--demo', '--export-plan', '--slo', 'ttft95<=1', '--loads', '1', '--seeds', '1'], 0);
      spec.b.nodes.find((n) => n.type === 'gateway').p.limit = 0.2;
      const { page } = await open();
      await begin(page);
      await loadPlan(page, spec);
      await page.waitForFunction(() => document.querySelector('#rv-variant').value === 'import');
      await page.locator('#rv-run').click();
      await verdict(page, 'pass');
      assert.match(await page.locator('.rv-mismatch').first().textContent(), /Success fell.*okShare/);
      assert.match(await page.locator('.rv-point').first().textContent(), /Success fell/);
      await loadPlan(page, { kind: 'invalid' });
      await page.locator('#rv-error').waitFor();
      assert.equal(await page.locator('[data-verdict]').count(), 0, 'a rejected plan cannot inherit the last decision');
    },
  },
  {
    name: 'GPU to API checks all forty simulations against the CLI and shows how much load B can afford',
    targets: ['file', 'http'],
    async run({ open, repo }) {
      const { page } = await open({
        init: () => {
          Object.defineProperty(navigator, 'clipboard', {
            value: {
              writeText: async (s) => {
                window.note = s;
              },
            },
          });
        },
      });
      const initial = await board(page);
      await begin(page);
      await checkLabels(page);
      await page.locator('#rv-example').click();
      await verdict(page, 'fail');
      assert.equal(await page.locator('[data-point]').count(), 4);
      const current = page.locator('[data-point="1"]');
      assert.match(await current.ariaSnapshot(), /1×.*Required.*A.*22\.87.*B.*24\.32.*5\/5/);
      const row = page.locator('[data-point="2"]');
      const name = await row.ariaSnapshot();
      assert.match(name, /1\.5×.*Required.*A.*43\.76.*B.*46\.75.*0\/5.*Both miss/);
      assert.match((await row.getAttribute('aria-description')) || '', /A.*seed.*B.*seed 10/);
      assert.equal(await page.locator('#rv-options').isVisible(), false);
      assert.equal(await page.locator('#rv-metric').inputValue(), '1');
      assert.match(await page.locator('.rv-lead h3').textContent(), /\$21\.75/);
      assert.match(await page.locator('#rv-summary').textContent(), /TTFT p95/);
      // Saturation at 2× belongs to the experiment. It should never look like a result for the selected 1.5× row.
      assert.doesNotMatch(await page.locator('.rv-detail').textContent(), /Both pools saturated/);
      await page.setViewportSize({ width: 1344, height: 852 });
      const wide = page.locator('#rv-form .rv-notes');
      assert.match(await wide.textContent(), /2×.*Both pools saturated/);
      const fit = await page.locator('#rv-view').evaluate((n) => n.scrollHeight - n.clientHeight);
      assert.ok(fit <= 2, 'All default sections fit in the desktop example, extra pixels ' + fit);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator('#rv-view .rv-notes').waitFor();
      assert.equal(await page.locator('.rv-notes').count(), 1);
      await page.setViewportSize({ width: 1344, height: 852 });
      await wide.waitFor();
      assert.equal(await page.locator('.rv-samples').evaluate((n) => n.open), false);
      assert.match(await page.locator('.rv-lead').textContent(), /seed 10.*46\.75/);
      assert.equal(await page.locator('.rv-worst').getAttribute('data-seed'), '10');
      const record = await reportOf(page),
        expected = cli(repo, ['--demo', '--json'], 1);
      assert.equal(record.buildId, expected.buildId);
      assert.deepEqual(record, expected);
      await page.locator('#rv-markdown').click();
      assert.match(await page.evaluate(() => window.note), /5\/5.*2\.58.*0\.45/);
      await page.locator('[data-point="3"]').click();
      assert.match(await page.locator('.rv-detail h4').textContent(), /^2×/);
      await page.locator('#rv-metric').selectOption('0');
      assert.match(await page.locator('.rv-samples summary').textContent(), /TTFT p95/);
      assert.equal(await page.locator('#rv-options').isVisible(), false);
      await page.locator('#rv-expand').click();
      await page.locator('[data-multiplier="1.5"]').click();
      assert.equal(await page.locator('[data-verdict]').count(), 0, 'an edit removes the old result');
      assert.equal(await page.locator('.rv-notes').count(), 0);
      assert.equal(await page.locator('#rv-markdown').isVisible(), false);
      await page.locator('#rv-run').click();
      await verdict(page, 'pass');
      assert.match(await page.locator('.rv-lead').textContent(), /24\.32/);
      assert.equal(await page.locator('[data-point="3"] .rv-fail').count(), 1, 'stress alone does not block B');
      await close(page);
      assert.deepEqual(await board(page), initial);
    },
  },
  {
    name: 'checking the starter third replica is one click, with a change of economics at 2×',
    async run({ open }) {
      const { page } = await open();
      await page.locator('[data-review-open]').click();
      await verdict(page, 'pass');
      assert.equal(await page.locator('#rv-metric').inputValue(), '0', 'show the latency trade-off even if success has less headroom');
      await page.locator('[data-point]').last().click();
      const success = page.locator('.rv-stats > div').nth(2);
      assert.match(await success.innerText(), /99\.97% → 99\.96%/);
      assert.equal(await success.locator('small').count(), 0, 'skip a success delta smaller than 0.01 pp');
      await page.locator('[data-point]').nth(1).click();
      assert.equal(await page.locator('.rv-samples').evaluate((n) => n.open), false);
      assert.equal(await page.locator('#rv-options').isVisible(), false);
      assert.equal(await page.locator('#rv-report').isVisible(), false);
      assert.deepEqual(await page.locator('[aria-pressed=true] .rv-series-name').allTextContents(), ['A', 'B']);
      await page.locator('.rv-samples summary').click();
      assert.equal(await page.locator('.rv-worst').isVisible(), true);
      const doc = await reportOf(page);
      const low = doc.points.find((p) => p.load === 1),
        high = doc.points.find((p) => p.load === 2);
      assert.equal(low.transition, 'fixed');
      assert.equal(high.transition, 'both_fail');
      assert.ok(low.b.mean.perHour > low.a.mean.perHour && high.b.mean.perHour < high.a.mean.perHour);
      assert.equal(low.b.passed, 3);
      assert.equal(high.b.passed, 0);
      assert.equal(low.b.mean.e2e95.toFixed(2), '14.28');
      await close(page);
      await begin(page);
      assert.equal(await page.locator('[data-verdict]').count(), 1, 'reopen the unchanged result');
      assert.equal(await page.locator('#rv-options').isVisible(), false, 'restored results keep the form collapsed');
      await page.locator('#rv-expand').click();
      const two = page.locator('[data-multiplier="2"]');
      assert.equal(await page.locator('[data-multiplier="1"]').getAttribute('aria-disabled'), 'true');
      await two.focus();
      await page.keyboard.press('Space');
      assert.equal(await two.getAttribute('aria-pressed'), 'true');
      assert.equal(await page.locator('#rv-loads').inputValue(), '1,2');
      assert.equal(await page.locator('#rv-stress').inputValue(), '0.5,1.5');
      assert.equal(await page.locator('[data-verdict]').count(), 0);
      assert.deepEqual((await planOf(page)).run.loads, [1, 2]);
      await page.locator('#rv-run').click();
      await verdict(page, 'fail');
      assert.match(await page.locator('.rv-lead p').textContent(), /^2×/);
    },
  },
  {
    name: 'export, import, link and history restore a plan with no automatic run or change to the recipient draft',
    async run({ open, repo }) {
      const { page } = await open({ hash: '?case=gpu-burst-to-api&variant=b' });
      await begin(page);
      assert.equal(await page.locator('#rv-variant').inputValue(), 'demo');
      assert.equal(await page.locator('[data-multiplier]').count(), 4);
      assert.equal(await page.locator('#rv-loads').isVisible(), false);
      await fast(page);
      assert.equal(await page.locator('[data-multiplier]').count(), 1);
      await page.locator('#rv-seed').fill('10');
      const spec = await planOf(page);
      assert.equal(spec.a.nodes.find((n) => n.id === 'r1').p.strategy, 'standby');
      assert.equal(spec.b.nodes.find((n) => n.id === 'r1').p.strategy, 'least');
      assert.equal(spec.run.seed, 10);
      assert.ok(!('verdict' in spec));
      await more(page);
      await page.locator('#rv-cli').click();
      assert.equal(await page.locator('#rv-copy-value').inputValue(), 'npx @ser_no/drylay review --spec review.json --format agent-v1');
      const pkg = JSON.parse(readFileSync(path.join(repo, 'package.json'), 'utf8'));
      assert.ok((await page.locator('#rv-copy-label').innerText()).includes(pkg.name + '@' + pkg.version));
      await more(page);
      await page.locator('#rv-link').click();
      await page.waitForFunction(() => document.querySelector('#rv-copy-value').value.includes('#s=1'));
      const hash = new URL(await page.locator('#rv-copy-value').inputValue()).hash;
      const { page: viewer } = await open({ hash });
      assert.equal(await viewer.locator('#dlg-review').isVisible(), false);
      assert.equal(await viewer.locator('#rv-progress').count(), 0);
      await begin(viewer);
      assert.equal(await viewer.locator('#rv-variant').inputValue(), 'shared');
      assert.deepEqual(await planOf(viewer), spec);
      await close(viewer);
      await viewer.locator('[data-shared-ab="b"]').click();
      await reloadTab(viewer);
      await begin(viewer);
      assert.deepEqual(await planOf(viewer), spec);
      const { page: recipient } = await open();
      const original = await board(recipient);
      await begin(recipient);
      await loadPlan(recipient, { ...spec, verdict: 'fail' });
      await recipient.waitForFunction(() => document.querySelector('#rv-variant').value === 'import');
      assert.equal(await recipient.locator('[data-verdict]').count(), 0);
      assert.deepEqual(await planOf(recipient), spec);
      await recipient.locator('#rv-run').click();
      await verdict(recipient, 'pass');
      await close(recipient);
      assert.deepEqual(await board(recipient), original);
    },
  },
  {
    name: 'invalid settings, malformed plans and a cancelled job leave no partial verdict or live effects',
    async run({ open }) {
      const { page } = await open();
      await page.locator('#run').click();
      await page.waitForFunction(() => window.__drylay.sim.t > 0);
      await page.locator('#run').click();
      const before = await board(page);
      await begin(page);
      await customLoads(page);
      await page.locator('#rv-loads').fill('1.5,1');
      assert.equal(await page.locator('#rv-run').isDisabled(), true);
      assert.equal(await page.locator('#rv-export').isDisabled(), true);
      await page.locator('#rv-loads').fill('1');
      await loadPlan(page, { kind: 'drylay-review', v: 12, run: {} });
      await page.locator('#rv-error').waitFor();
      assert.match(await page.locator('#rv-error').textContent(), /drylay-review/);
      await page.locator('#rv-window summary').click();
      await page.locator('#rv-seeds').fill('15');
      await page.locator('#rv-run').click();
      await page.waitForFunction(() => document.querySelector('#rv-progress')?.value > 0);
      await page.locator('#rv-cancel').click();
      assert.equal(await page.locator('#rv-progress').count(), 0);
      assert.equal(await page.locator('#rv-markdown').isVisible(), false);
      await page.locator('#rv-run').click();
      await page.locator('#rv-cancel').waitFor();
      await close(page);
      await begin(page);
      assert.equal(await page.locator('[data-verdict]').count(), 0);
      await page.locator('#rv-window summary').click();
      await page.locator('#rv-seeds').fill('1');
      await page.locator('#rv-duration').fill('0.01');
      await page.locator('#rv-warmup').fill('0');
      await page.locator('#rv-run').click();
      await verdict(page, 'missing');
      await close(page);
      assert.deepEqual(await board(page), before);
    },
  },
  {
    name: 'a saved live run opens its own diagram under load without overwriting pinned A',
    async run({ open }) {
      const { page } = await open();
      const change = async (value) => {
        await page.locator('#cfg-thr').fill(value);
        await page.locator('#cfg-thr').blur();
      };
      await begin(page);
      await page.locator('#rv-pin').click();
      await page.locator('#dlg-review').waitFor({ state: 'hidden' });
      await change('70');
      await page.locator('#run').click();
      await page.waitForFunction(() => window.__drylay.sim.t > 1);
      await page.locator('#run').click();
      await page.locator('[data-ab="save"]').click();
      const saved = page.locator('#st-ab-btn [data-review-open]');
      assert.equal(await saved.count(), 1);
      await change('65');
      const snapshot = await board(page);
      await saved.click();
      assert.equal(await page.locator('#rv-variant').inputValue(), 'baseline');
      assert.match(await page.locator('.rv-preview').innerText(), /from zero/);
      assert.equal(await page.locator('#rv-progress, [data-verdict]').count(), 0);
      const spec = await planOf(page);
      assert.deepEqual([spec.a.cfg.thr, spec.b.cfg.thr], [70, 65]);
      await close(page);
      assert.equal(await saved.evaluate((b) => b === document.activeElement), true);
      assert.deepEqual(await board(page), snapshot);
      await begin(page);
      await page.locator('#rv-variant').selectOption('pin');
      const pinned = await planOf(page);
      assert.deepEqual([pinned.a.cfg.thr, pinned.b.cfg.thr], [75, 65]);
      await close(page);
      await page.locator('[data-ab="drop"]').click();
      assert.equal(await saved.count(), 0);
    },
  },
  {
    name: 'pin at time zero, edit the board and review the actual before/after pair with scoped targets',
    async run({ open }) {
      const { page } = await open();
      await begin(page);
      await page.locator('#rv-pin').click();
      await page.locator('#dlg-review').waitFor({ state: 'hidden' });
      await page.locator('#cfg-thr').fill('70');
      await page.locator('#cfg-thr').blur();
      await begin(page);
      assert.equal(await page.locator('#rv-variant').inputValue(), 'pin');
      const plan = await planOf(page);
      assert.equal(plan.a.cfg.thr, 75);
      assert.equal(plan.b.cfg.thr, 70);
      await fast(page);
      await page.locator('#rv-mode').click();
      await page.locator('#rv-slo').fill('source:bad-id.ttft95<=1');
      assert.equal(await page.locator('#rv-run').isDisabled(), true);
      await page.locator('#rv-slo').fill('source:n1.ttft95<=20');
      await page.locator('#rv-run').click();
      await verdict(page, 'pass');
      assert.match(await page.locator('.rv-lead').textContent(), /n1/);
      await page.locator('#rv-expand').click();
      await page.locator('#rv-pin').click();
      assert.equal(await page.locator('#rv-variant').inputValue(), 'grow');
      assert.equal(await page.locator('[data-verdict]').count(), 0);
      await close(page);
      assert.equal((await board(page)).t, 0);
    },
  },
  {
    name: 'a forged summary is inert, as is markup in a client ID',
    async run({ open }) {
      const { page } = await open();
      await begin(page);
      await fast(page);
      const spec = await planOf(page);
      const id = '<b id="xx">client</b>';
      for (const g of [spec.a, spec.b]) {
        const n = g.nodes.find((x) => x.id === 'n1');
        for (const e of g.edges) if (e.from === n.id) e.from = id;
        n.id = id;
      }
      spec.run.slo = 'source:' + id + '.okShare>=50%';
      const payload = {
        ...spec.a,
        ab: { graphB: spec.b, review: { v: 1, run: spec.run }, summary: { a: { arr: 9999999 }, b: { arr: 12345678 } } },
      };
      const { page: other } = await open({ hash: '#s=1g.' + gzipSync(JSON.stringify(payload)).toString('base64url') });
      assert.equal(await other.locator('.case-card table').count(), 0);
      await begin(other);
      await other.locator('#rv-run').click();
      await verdict(other, 'pass');
      assert.equal(await other.locator('#xx').count(), 0);
      assert.match(await other.locator('.rv-lead').textContent(), /<b id="xx">client/);
    },
  },
  {
    name: 'custom loads accept decimal commas in Russian without splitting a single load in two',
    async run({ open }) {
      const { page } = await open({ hash: '?lang=ru' });
      await begin(page);
      await page.locator('#rv-custom summary').click();
      await page.locator('#rv-stress').fill('0,5 1 2');
      await page.locator('#rv-loads').fill('1,5');
      const doc = await planOf(page);
      assert.deepEqual(doc.run.loads, [1.5]);
      assert.deepEqual(doc.run.stress, [0.5, 1, 2]);
      await page.locator('[data-multiplier="1"]').click();
      assert.equal(await page.locator('#rv-loads').inputValue(), '1 1,5');
      await page.locator('#rv-loads').fill('1 2');
      assert.match(await page.locator('#rv-error').textContent(), /совпадать/);
      await page.locator('#rv-loads').fill('1,0,2');
      assert.equal(await page.locator('#rv-run').isDisabled(), true);
      assert.match(await page.locator('#rv-error').textContent(), /пробел/);
    },
  },
  {
    name: 'the mobile toolbar and report fit narrow screens, in Russian with the dark palette',
    async run({ open }) {
      const { page } = await open({ hash: '?lang=ru&theme=dark', viewport: { width: 390, height: 844 } });
      const overflow = (selector) => page.locator(selector).evaluate((el) => el.scrollWidth - el.clientWidth);
      for (const width of [320, 360, 375, 390, 430, 540, 680, 820, 900, 1024, 1280]) {
        await page.setViewportSize({ width, height: 844 });
        assert.ok((await overflow('#top')) <= 1, 'toolbar ' + width);
        if (width === 390) assert.ok((await page.locator('#top').boundingBox()).height <= 46);
      }
      await page.setViewportSize({ width: 390, height: 844 });
      await begin(page);
      assert.match(await page.locator('#review-heading').textContent(), /под нагрузкой/);
      await checkLabels(page);
      assert.match(await page.locator('[data-multiplier="0.5"]').textContent(), /0,5×/);
      assert.ok((await overflow('#rv-form')) <= 1);
      await page.locator('#rv-example').click();
      await verdict(page, 'fail');
      assert.match(await page.locator('.rv-lead').textContent(), /46,75/);
      await page.locator('.rv-samples summary').click();
      for (const width of [320, 360, 390, 430, 768, 800, 900, 1280]) {
        await page.setViewportSize({ width, height: 844 });
        for (const name of ['#dlg-review', '.rv-body', '#rv-view', '.rv-chart', '.rv-samples > div'])
          assert.ok((await overflow(name)) <= 1, name + ' ' + width);
        const row = page.locator('.rv-worst');
        const table = page.locator('.rv-samples').getByRole('table');
        assert.equal(await table.getByRole('columnheader').count(), 6);
        assert.equal(await row.getByRole('rowheader').count(), 1);
        assert.equal(await row.getByRole('cell').count(), 5);
        assert.match(await row.innerText(), /\d+\s*\/\s*\d+/);
        const verdict = row.locator('td').last();
        assert.ok(await verdict.isVisible());
        assert.ok(await verdict.evaluate((el) => el.getBoundingClientRect().right <= innerWidth && el.scrollWidth <= el.clientWidth + 1));
      }
      await page.setViewportSize({ width: 390, height: 844 });
      assert.equal(await page.locator('#rv-options').isVisible(), false);
      await page.locator('#rv-expand').click();
      assert.equal(await page.locator('#rv-run').isVisible(), true);
      await close(page);
      assert.equal(await page.evaluate(() => document.activeElement.id), 'review');
    },
  },
];
