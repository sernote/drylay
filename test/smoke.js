/* Быстрая проверка, что CLI жив: node test/smoke.js */
const path = require('path'), assert = require('assert');
const fs = require('fs'), os = require('os');
// The legacy assertions below verify the Russian CLI. Exercise English in a fresh process too.
process.env.DRYLAY_LANG = 'ru';
const { main, linfit, lastExit, resetExit, compareMetric, csvLine } = require('../cli.js');
const { invocation } = require('../cli/program.js');
const C = (f) => path.join(__dirname, '..', 'cases', f || '');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'drylay-'));
const copyCase = (name) => { const d = path.join(tmp(), name); fs.cpSync(C(name), d, { recursive: true }); return d; };
const S = (f) => path.join(__dirname, '..', 'scenarios', f), E = (f) => path.join(__dirname, '..', 'examples', f);
const J = (...a) => JSON.parse(main([...a, '--json']));
let n = 0; const ok = (name, f) => { f(); n++; console.log('ok  ' + name); };

ok('CLI language and bundled case lookup outside the project', () => {
  const cwd = tmp();
  const cli = path.join(__dirname, '..', 'cli.js');
  const run = (lang, ...args) => {
    const env = { ...process.env };
    if (lang) env.DRYLAY_LANG = lang; else delete env.DRYLAY_LANG;
    return require('child_process').spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf8' });
  };
  const passed = (result) => { assert.strictEqual(result.status, 0, result.stderr); return result.stdout; };
  const slug = 'replica-prefix-cache';
  assert(passed(run(null, 'help')).includes('command line'));
  assert(passed(run('ru', 'help')).includes('Флаги прогона'));
  assert(passed(run('ru', '--lang', 'en', 'help')).includes('command line'));
  assert(passed(run(null, '--lang', 'ru', 'help')).includes('Флаги прогона'));
  for (const args of [['--lang'], ['--lang', 'xx', 'help']]) assert.strictEqual(run(null, ...args).status, 2);
  const inRepo = (...args) => require('child_process').spawnSync(process.execPath, ['cli.js', ...args], { cwd: path.join(__dirname, '..'), encoding: 'utf8' });
  const version = require('../package.json').version;
  for (const args of [['--version'], ['-v'], ['--lang', 'ru', '--version']]) {
    assert.deepStrictEqual([run(null, ...args).status, run(null, ...args).stdout], [0, version + '\n'], args.join(' '));
    assert.strictEqual(inRepo(...args).stdout, version + '\n');
  }
  // From a folder beside a checkout the shorter relative path, computed on real paths, is the one shown. A process
  // reports its working directory as a real path, while the script path it started with can pass through a link, as
  // the temporary folder does on macOS. Two empty folders stand in for the checkout and its neighbour, and a link made
  // here (a junction, which Windows allows without extra rights) leads to the checkout on any system.
  const parent = fs.realpathSync(tmp());
  try {
    for (const dir of ['checkout', 'beside']) fs.mkdirSync(path.join(parent, dir));
    const script = path.join(parent, 'checkout', 'cli.js'), link = path.join(parent, 'link');
    fs.symlinkSync(path.join(parent, 'checkout'), link, 'junction');
    assert.strictEqual(invocation({ argv1: path.join(link, 'cli.js'), mainFile: script, script, cwd: path.join(parent, 'beside') }),
      'node ' + path.join('..', 'checkout', 'cli.js'));
  } finally { fs.rmSync(parent, { recursive: true, force: true }); }
  for (const lang of ['en', 'ru']) {
    // A hint names the command that works from the directory it was run in: the script by its path elsewhere.
    const hint = / node (\S+) run scenarios\/gateway\.json/.exec(run(lang, 'run').stderr);
    assert(hint && fs.realpathSync(path.resolve(cwd, hint[1])) === fs.realpathSync(cli), run(lang, 'run').stderr);
    assert(!run(lang, 'help').stdout.includes('node cli.js'));
    // The schema reference is a document: run by path from elsewhere it is still the committed one, without local paths.
    assert.strictEqual(run(lang, 'schema').stdout, fs.readFileSync(path.join(__dirname, '..', 'docs', lang === 'ru' ? 'SCHEMA.ru.md' : 'SCHEMA.md'), 'utf8'), lang);
    assert(inRepo('run').stderr.includes('node cli.js run scenarios/gateway.json'));
    const error = run(lang, 'run', S('gateway.json'), '--set', 'unknown.rps=1').stderr;
    assert.strictEqual(error.includes('«'), lang === 'ru', 'node names use localized quotes');
  }
  const english = passed(run(null, 'case', 'run', slug));
  assert(!english.includes('..') && !english.includes('«'), 'English output uses English punctuation');
  assert(english.includes('A second replica splits prefix cache reuse') && english.includes('Result: case passed.'));
  const en = JSON.parse(passed(run(null, 'case', 'run', slug, '--json')));
  const ru = JSON.parse(passed(run('ru', 'case', 'run', slug, '--json')));
  assert.strictEqual(en.case, slug);
  assert.strictEqual(ru.title, 'Вторая реплика делит кэш префиксов');
  assert.deepStrictEqual(en.a, ru.a);
  assert.deepStrictEqual(en.b, ru.b);
  assert.strictEqual(run(null, 'case', 'record', slug).status, 2, 'record requires an explicit local directory');
  const local = path.join(cwd, slug);
  fs.cpSync(C(slug), local, { recursive: true });
  const file = path.join(local, 'case.json'), custom = JSON.parse(fs.readFileSync(file, 'utf8'));
  custom.title = 'Мой {0} и $1';
  fs.writeFileSync(file, JSON.stringify(custom));
  for (const lang of [null, 'ru']) {
    const out = passed(run(lang, 'case', 'run', slug));
    assert(out.includes(custom.title), 'local case has priority and its authored text survives formatting');
  }
});

ok('case list names every bundled case in Markdown and JSON, in both languages, from any directory', () => {
  const cwd = tmp(), cli = path.join(__dirname, '..', 'cli.js');
  const run = (lang, ...args) => require('child_process').spawnSync(process.execPath, [cli, ...args], { cwd, env: { ...process.env, DRYLAY_LANG: lang }, encoding: 'utf8' });
  const bundled = fs.readdirSync(C()).filter((d) => fs.existsSync(C(path.join(d, 'case.json')))).sort();
  assert(bundled.length >= 8 && bundled.includes('timestamp-in-prompt'));
  for (const lang of ['en', 'ru']) {
    const text = run(lang, 'case', 'list');
    assert.strictEqual(text.status, 0, text.stderr);
    for (const slug of bundled) assert(text.stdout.includes(`| ${slug} |`), `${lang} ${slug}`);
    const example = / node (\S+) case run timestamp-in-prompt/.exec(text.stdout);
    assert(example && fs.realpathSync(path.resolve(cwd, example[1])) === fs.realpathSync(cli), text.stdout);
    const json = run(lang, 'case', 'list', '--json');
    assert.strictEqual(json.status, 0, json.stderr);
    const doc = JSON.parse(json.stdout);
    assert.strictEqual(doc.command, 'case list');
    assert.deepStrictEqual(doc.cases.map((c) => c.case), bundled);
    for (const c of doc.cases) {
      const authored = JSON.parse(fs.readFileSync(C(path.join(c.case, 'case.json')), 'utf8'));
      const tr = (lang === 'ru' && authored.translations && authored.translations.ru) || {};
      assert.strictEqual(c.title, tr[authored.title] || authored.title, `${lang} ${c.case}`);
      assert.strictEqual(c.question, tr[authored.question] || authored.question, `${lang} ${c.case}`);
      assert(['assumed', 'calibrated', 'validated'].includes(c.basis), c.basis);
      assert(text.stdout.includes(c.title), `${lang}: the Markdown table shows the title of ${c.case}`);
    }
    assert.strictEqual(doc.cases.find((c) => c.case === 'inferencex-glm5-decode').basis, 'validated');
    // A slug that names nothing, and an unknown case command, point to the list.
    const missing = run(lang, 'case', 'run', 'no-such-case');
    assert.strictEqual(missing.status, 2);
    assert(missing.stderr.includes('no-such-case') && missing.stderr.includes('timestamp-in-prompt') && / node \S+ case list/.test(missing.stderr), missing.stderr);
    const unknown = run(lang, 'case', 'frobnicate');
    assert.strictEqual(unknown.status, 2);
    assert(unknown.stderr.includes('case list'), unknown.stderr);
  }
  assert.strictEqual(run('en', 'case', 'list', 'cases').status, 2, 'case list takes no directory');
});

ok('every CLI message has a Russian translation and preserves formatting placeholders', () => {
  // CLI messages use double-quoted English literals as their catalog keys, in cli.js and the modules under cli/.
  const dir = path.join(__dirname, '..', 'cli');
  const source = [path.join(__dirname, '..', 'cli.js'), ...fs.readdirSync(dir).filter((f) => f.endsWith('.js')).map((f) => path.join(dir, f))].map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  const calls = [...source.matchAll(/(?<!function )\bmsg\(/g)];
  const messages = [...source.matchAll(/\bmsg\(("(?:\\.|[^"\\])*")/g)].map((m) => JSON.parse(m[1]));
  assert.strictEqual(messages.length, calls.length, 'use a literal message and add it to the catalog');
  const catalog = require('../cli.ru.json');
  assert.deepStrictEqual(Object.keys(catalog).sort(), [...new Set(messages)].sort());
  const slots = (text) => (text.match(/\{\d+\}/g) || []).sort();
  for (const english of messages) {
    assert(catalog[english].length > 0, english);
    assert.deepStrictEqual(slots(english), slots(catalog[english]), english);
  }
});

ok('assumed basis reads «условно» in Russian and keeps the warning about absolute numbers', () => {
  const { BASIS, BASIS_HINT } = require('../scenario/document.js');
  assert.strictEqual(BASIS.assumed, 'условно');
  assert.strictEqual(BASIS_HINT.assumed, 'Параметры условные: сравнивать варианты можно, абсолютным числам верить нельзя');
  const root = path.join(__dirname, '..');
  const texts = {
    'cli.ru.json': fs.readFileSync(path.join(root, 'cli.ru.json'), 'utf8'),
    'docs/SCHEMA.ru.md': fs.readFileSync(path.join(root, 'docs/SCHEMA.ru.md'), 'utf8'),
    'ui/shell.html': fs.readFileSync(path.join(root, 'ui/shell.html'), 'utf8'),
    'ui/graph-view.js': fs.readFileSync(path.join(root, 'ui/graph-view.js'), 'utf8'),
  };
  for (const [file, text] of Object.entries(texts)) {
    assert(!/[Вв]ыдуман|потолка/.test(text), `${file} still calls assumed numbers made up`);
  }
  for (const file of ['cli.ru.json', 'docs/SCHEMA.ru.md', 'ui/shell.html', 'ui/graph-view.js']) assert(/[Уу]словн/.test(texts[file]), `${file} names assumed numbers «условно»`);
});

ok('schema перечисляет типы',() => assert(main(['schema']).includes('### llm')));
ok('check шаблонов', () => { for (const f of ['gateway.json', 'rag.json', 'agent.json', 'day.json', 'replay.json']) assert(main(['check', S(f)]).includes('Замечаний нет'), f); });
ok('init platform создаёт 9-узловую стартовую схему без замечаний и мёртвых узлов', () => {
  const raw = main(['init', 'platform']);
  const doc = JSON.parse(raw);
  assert.strictEqual(doc.nodes.length, 9);
  assert.strictEqual(doc.edges.length, 8);
  const f = path.join(tmp(), 'platform.json');
  fs.writeFileSync(f, raw);
  assert(main(['check', f]).includes('Замечаний нет'), 'check platform');
  const r = J('run', f, '--seeds', '1', '--duration', '120', '--warmup', '0');
  assert.strictEqual(r.nodes.length, 9);
  // The external API is the overflow path: the pool has headroom at the start, so the API carries traffic once LLM-1 is down.
  const api = 'Внешний API', down = J('run', f, '--seeds', '1', '--duration', '120', '--warmup', '0', '--event', '0:kill:LLM-1');
  for (const node of r.nodes) if (node.name !== api) assert(node.rps > 0, `node ${node.name} must carry traffic, got ${node.rps}`);
  assert(down.nodes.find((x) => x.name === api).rps > 0, 'the external API takes the failover');
  // template('gateway') stays 6 nodes unchanged
  const gw = JSON.parse(main(['init', 'gateway']));
  assert.strictEqual(gw.nodes.length, 6);
  assert.strictEqual(gw.edges.length, 5);
});
ok('run детерминирован', () => { const a = J('run', S('gateway.json'), '--seeds', '1', '--duration', '120'), b = J('run', S('gateway.json'), '--seeds', '1', '--duration', '120'); assert.strictEqual(a.mean.ttft95, b.mean.ttft95); assert(a.mean.okShare > 0.99); });
ok('compare: один трафик у A и B', () => { const r = J('compare', S('gateway.json'), '--set-b', '@router.strategy=rr', '--seeds', '2', '--duration', '120'); assert.strictEqual(r.metrics.arr.a, r.metrics.arr.b); });
ok('перегрузка видна', () => { const r = J('run', S('gateway.json'), '--set', 'traffic=3', '--seeds', '1', '--duration', '200'); assert(r.mean.ttft95 > 2 || r.mean.okShare < 0.99); });
ok('pool меняет число нод', () => { const r = J('run', S('gateway.json'), '--set', 'pool:@llm=5', '--seeds', '1', '--duration', '60'); assert.strictEqual(r.mean.nLlm, 5); });
ok('событие kill даёт ошибки или повторы', () => { const r = J('run', S('gateway.json'), '--event', '30:kill:LLM-2', '--seeds', '1', '--duration', '120'); assert(r.nodes.find((x) => x.name === 'LLM-2').rps < r.nodes.find((x) => x.name === 'LLM-1').rps); });
ok('trace проигрывается целиком', () => { const r = J('run', S('replay.json'), '--seeds', '1'); assert(r.mean.arr > 1000 && r.mean.hit > 0.5); });
ok('capacity находит предел', () => { const r = J('capacity', S('gateway.json'), '--slo', 'ttft95<=1.5,okShare>=99.5', '--seeds', '1', '--duration', '200'); assert(r.maxFactor > 1 && r.maxFactor < 2); });
ok('calibrate восстанавливает параметры', () => { const r = J('calibrate', '--obs', E('observed-node.json')); assert(Math.abs(r.fitted.decodeTps - 66) < 2 && r.fitted.prefillTps > 10000); });
ok('linfit', () => { const f = linfit([0, 1, 2], [1, 3, 5]); assert(Math.abs(f.a - 1) < 1e-9 && Math.abs(f.b - 2) < 1e-9); });
ok('понятная ошибка на опечатке', () => assert.throws(() => main(['run', S('gateway.json'), '--set', '@llm.nope=1']), /нет параметра/));
ok('флаги: неизвестный или неприменимый — понятная ошибка; поддерживаемые формы работают', () => {
  const bad = [
    [['run', S('gateway.json'), '--slo', 'okShare>=99'], /--slo не действует в команде run.*compare, sweep, capacity/],
    [['run', S('gateway.json'), '--seedz', '3'], /Нет флага --seedz.*--seeds/],
    [['run', S('gateway.json'), '--bogus'], /Нет флага --bogus/],
    [['run', S('gateway.json'), '-x'], /Нет флага -x/],
    [['run', S('gateway.json'), '--traffic', '5'], /--traffic не действует в команде run/],
    [['run', S('gateway.json'), '--csv'], /--csv не действует в команде run.*sweep/],
    [['check', S('gateway.json'), '--json'], /--json не действует в команде check/],
    [['capacity', S('gateway.json'), '--slo', 'okShare>=99', '--pool', '@llm'], /--pool и --traffic действуют только с --find nodes/],
    [['case', 'run', C('timestamp-in-prompt'), '--seeds', '2'], /--seeds не действует в команде case run/],
    [['case', 'new', path.join(tmp(), 'x'), '--json'], /--json не действует в команде case new/],
    [['run', S('gateway.json'), '--slo', 'x', '--help'], /--slo не действует в команде run/],   // неприменимый флаг — ошибка и рядом с --help
    [['help', '--typo'], /Нет флага --typo/],
    [['schema', '-o', '--typo'], /У флага -o нет значения: следом флаг --typo/],   // флаг не проглатывается как значение
    [['run', S('gateway.json'), '--set', '--json'], /У флага --set нет значения: следом флаг --json/],
    [['run', S('gateway.json'), '--seed', '-1'], /--seed должно быть числом/],   // отрицательное число — значение, его проверяет сама команда
  ];
  for (const [argv, re] of bad) assert.throws(() => main(argv), re, argv.join(' '));
  for (const argv of [['help'], ['--help'], ['-h'], ['run', '--help'], ['run', S('gateway.json'), '-h'], ['case', '--help']]) assert.strictEqual(main(argv), main([]), argv.join(' '));
  const d = path.join(tmp(), 'c'); assert(/Создал/.test(main(['case', 'new', d, '--from', S('gateway.json')])));
  for (const o of ['-o', '--out']) { const f = path.join(tmp(), 'out.md'); main(['check', S('gateway.json'), o, f]); assert(fs.readFileSync(f, 'utf8').includes('Замечаний нет'), o); }
  const sc = path.join(tmp(), 's.json'), sc2 = path.join(tmp(), 's2.json'); fs.copyFileSync(S('gateway.json'), sc);
  main(['calibrate', '--obs', E('observed-node.json'), '--apply', sc, '--out', sc2]);
  assert.strictEqual(JSON.parse(fs.readFileSync(sc2, 'utf8')).basis, 'calibrated'); assert.strictEqual(JSON.parse(fs.readFileSync(sc, 'utf8')).basis, 'assumed');
  assert(main(['sweep', S('gateway.json'), '--vary', 'traffic=1', '--seeds', '1', '--duration', '30', '--slo', 'okShare>=99', '--metrics', 'okShare', '--best', 'okShare', '--csv']).startsWith('traffic,'));
  const r = require('child_process').spawnSync(process.execPath, [path.join(__dirname, '..', 'cli.js'), 'run', S('gateway.json'), '--slo', 'okShare>=99'], { encoding: 'utf8' });
  assert.strictEqual(r.status, 2); assert(/^Ошибка: Флаг --slo не действует в команде run/.test(r.stderr), r.stderr);
});
ok('справка: --slo не среди флагов прогона, у каждой команды свои', () => {
  const h = main(['help']), common = h.slice(h.indexOf('Флаги прогона'), h.indexOf('\n\n', h.indexOf('Флаги прогона')));
  assert(common.length > 0 && !/--slo|--csv|--json/.test(common), common);
  for (const x of ['compare', 'sweep', 'capacity']) assert(new RegExp(`\\n  ${x}\\b.*--slo`).test(h), x);
});
ok('деньги: $ за успешный запрос подписан и описан в CLI и схеме', () => {
  const txt = main(['run', S('gateway.json'), '--seeds', '1', '--duration', '30']);
  assert(/\| \$ за успешный запрос \|/.test(txt), txt);
  assert(/расходы за окно замера.*делённые на успешные завершения за то же окно/.test(txt), 'пояснение под таблицей');
  const sch = main(['schema']); assert(/`runs\[\]\.even`.*первого внешнего API в `nodes\[\]`.*apiName.*ту же долю промпта из кэша/.test(sch), 'even в схеме');
  assert(/\| `perReq` \| \$ за успешный запрос: расходы за окно замера, делённые на успешные завершения за то же окно/.test(sch), 'схема');
});
ok('TPOT: run, sweep, capacity --slo и backtest видят tpot50/tpot95 в мс на токен', () => {
  const r = J('run', S('gateway.json'), '--seeds', '1', '--duration', '120');
  assert(r.mean.tpot50 > 15 && r.mean.tpot95 >= r.mean.tpot50 && r.mean.tpot95 < 45, `TPOT ${r.mean.tpot50} / ${r.mean.tpot95}`);
  assert(/\| TPOT p50, мс на токен \|/.test(main(['run', S('gateway.json'), '--seeds', '1', '--duration', '60'])), 'строка в таблице run');
  const sw = J('sweep', S('gateway.json'), '--vary', 'traffic=0.5,1', '--metrics', 'tpot95', '--seeds', '1', '--duration', '120');
  assert(sw.rows[1].mean.tpot95 > sw.rows[0].mean.tpot95, 'TPOT растёт с трафиком');
  const c = J('capacity', S('gateway.json'), '--slo', 'tpot95<=30', '--seeds', '1', '--duration', '200');
  assert(c.maxFactor > 0.3 && c.maxFactor < 1, 'предел по TPOT ниже текущего трафика: ' + c.maxFactor);
  assert(c.atLimit.tpot95 <= 30 && /TPOT p95, мс на токен: [\d.]+ \(нужно <= 30\.00\)/.test(c.firstViolation.join(';')), c.firstViolation.join(';'));
  assert(/\| TPOT p95, мс на токен \| [\d.]+ \|/.test(main(['capacity', S('gateway.json'), '--slo', 'tpot95<=30', '--seeds', '1', '--duration', '100'])), 'TPOT в таблице на пределе');
  const f = path.join(tmp(), 'fact.json'); fs.writeFileSync(f, JSON.stringify({ duration: 120, metrics: { tpot50: 23, tpot95: 26 } }));
  const b = J('backtest', S('gateway.json'), '--obs', f, '--seeds', '1');
  assert.strictEqual(b.metrics.tpot50.fact, 23); assert(b.metrics.tpot95.model > 20, 'модель в мс, а не в долях');
  assert(/\| `tpot95` \| TPOT p95, мс на токен: .*среднее на запрос.*inter_token_latency/.test(main(['schema'])), 'схема объясняет метрику');
});
ok('TPOT: граница SLO на постоянных 40 ток/с — <= проходит, < нет; среднее по seed не даёт ложных нарушений', () => {
  for (const node of [{ id: 'm', type: 'api', name: 'API', x: 280, y: 60, p: { tps: 40, ttftMs: 15 } }, { id: 'm', type: 'llm', name: 'LLM', x: 280, y: 60, p: { decodeTps: 40, batchPenalty: 0, maxBatchedTokens: 0, maxSeqs: 256 } }]) {
    const f = path.join(tmp(), 's.json');
    fs.writeFileSync(f, JSON.stringify({ dir: 'h', cfg: { thr: 75 }, nodes: [{ id: 's', type: 'source', name: 'Клиент', x: 40, y: 60, p: { rps: 40, prompt: 20, sharedPct: 0, out: 8 } }, node], edges: [{ from: 's', to: 'm' }] }));
    for (const seeds of ['1', '3', '5']) {
      const base = ['--vary', 'traffic=1,2', '--warmup', '0', '--duration', '30', '--seeds', seeds, '--metrics', 'tpot95'];
      const le = J('sweep', f, ...base, '--slo', 'tpot95<=25'), lt = J('sweep', f, ...base, '--slo', 'tpot95<25');
      for (const r of le.rows) { assert.strictEqual(r.mean.tpot95, 25, `${node.type}, seeds ${seeds}`); assert.strictEqual(r.min.tpot95, 25); assert.strictEqual(r.max.tpot95, 25); }
      assert.deepStrictEqual(le.rows.map((r) => r.slo), [true, true], `${node.type}, seeds ${seeds}: <= 25`);
      assert.deepStrictEqual(lt.rows.map((r) => r.slo), [false, false], `${node.type}, seeds ${seeds}: < 25`);
    }
    const c = J('capacity', f, '--slo', 'tpot95<=25', '--warmup', '0', '--duration', '20', '--seeds', '3');
    assert.strictEqual(c.maxFactor, 64, node.type + ': TPOT постоянен, предела по нему нет');
  }
});
ok('прежние метрики не сдвинулись: длинный прогон, больше 40 000 ответов', () => {
  const r = J('run', S('gateway.json'), '--seeds', '1', '--duration', '1500', '--set', 'traffic=4', '--set', 'pool:@llm=9');
  assert(r.mean.arr > 40000);   // числа сняты с физикой vLLM (chunked prefill + единый KV-пул)
  assert.deepStrictEqual([r.mean.arr, r.mean.ttft50, r.mean.ttft95, r.mean.e2e50, r.mean.e2e95], [47939, 20.941806106409672, 23.33575066102651, 29.62999999997305, 43.67999999996027]);
});
ok('TPOT: compare не выдумывает разницу, если у одной стороны нет выборки', () => {
  const pick = (r) => r.metrics.tpot95;
  for (const [set, setB, nullSide] of [[[], ['--set-b', '@source.klass=batch'], 'b'], [['--set', '@source.klass=batch'], ['--set-b', '@source.klass=interactive'], 'a']]) {
    const m = pick(J('compare', S('gateway.json'), ...set, ...setB, '--seeds', '2', '--duration', '60'));
    assert.strictEqual(m[nullSide], null, nullSide + ' без выборки'); assert(m[nullSide === 'a' ? 'b' : 'a'] > 10);
    assert.strictEqual(m.delta, null, 'нет разницы'); assert.strictEqual(m.direction, '', 'нет направления'); assert.strictEqual(m.sameSign, null); assert.strictEqual(m.pairs, 0);
    assert.strictEqual(m.verdict, 'нет данных');
  }
  const txt = main(['compare', S('gateway.json'), '--set-b', '@source.klass=batch', '--seeds', '1', '--duration', '60']);
  assert(/\| TPOT p95, мс на токен \| [\d.]+ \| — \| — \| — \| нет данных \|/.test(txt), 'строка в таблице: ' + (txt.split('\n').find((l) => /TPOT p95/.test(l))));
});
ok('compare: устойчивость и направление только по сравнимым парам seed', () => {
  const R = (vals) => ({ mean: { tpot95: (() => { const v = vals.filter((x) => x != null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; })() }, runs: vals.map((x) => ({ s: { tpot95: x } })) });
  let m = compareMetric('tpot95', R([20, 22, 24]), R([21, 23, 25]), 3);
  assert.deepStrictEqual([m.sameSign, m.pairs, m.verdict, m.direction], [3, 3, 'устойчиво, 3/3', 'хуже'], 'полные данные — как раньше');
  m = compareMetric('tpot95', R([20, 22, 24]), R([21, null, 25]), 3);
  assert.strictEqual(m.pairs, 2); assert.strictEqual(m.sameSign, 2); assert.strictEqual(m.direction, ''); assert.strictEqual(m.verdict, 'неполные данные, 2/2 пар из 3');
  m = compareMetric('tpot95', R([20, null]), R([null, 25]), 2);
  assert.strictEqual(m.pairs, 0); assert.strictEqual(m.direction, ''); assert.strictEqual(m.verdict, 'неполные данные, 0/0 пар из 2');
});
ok('кейс: ratio и diff при пустой выборке у одной стороны не держатся', () => {
  for (const [a, b] of [[[], ['@source.klass=batch']], [['@source.klass=batch'], []]]) {
    const d = path.join(tmp(), 'k'); fs.mkdirSync(d); fs.copyFileSync(S('gateway.json'), path.join(d, 'scenario.json'));
    fs.writeFileSync(path.join(d, 'case.json'), JSON.stringify({ title: 't', question: 'q', answer: 'a', scenario: 'scenario.json', run: { duration: '60', seeds: 1 },
      variants: { a: { label: 'a', set: a }, b: { label: 'b', set: b } },
      claims: [{ metric: 'tpot95', on: 'ratio', min: -1e9, max: 1e9 }, { metric: 'tpot95', on: 'diff', min: -1e9, max: 1e9 }] }));
    resetExit(); const r = J('case', 'run', d); resetExit();
    assert.strictEqual(r.ok, false, JSON.stringify(a));
    for (const q of r.claims) { assert.strictEqual(q.ok, false, q.on); assert.strictEqual(q.value, null, q.on); }
  }
});
ok('sweep --best: метрика без лучшего направления требует :high или :low, направление выбирает лучший вариант', () => {
  const args = ['sweep', S('gateway.json'), '--vary', '@llm.maxSeqs=16,32,64', '--metrics', 'tokPerSec', '--seeds', '1', '--duration', '120', '--warmup', '0'];
  assert.throws(() => main([...args, '--best', 'tokPerSec']), /--best tokPerSec:high/);
  assert.throws(() => main([...args, '--best', 'tokPerSec:up']), /--best: неверное направление «up»\. Укажите :high или :low\./);
  assert.deepStrictEqual(J(...args, '--best', 'tokPerSec:high').best, ['32']);
  assert.deepStrictEqual(J(...args, '--best', 'tokPerSec:low').best, ['16']);
  assert.strictEqual(J(...args, '--best', 'tokPerSec:high').bestBy, 'tokPerSec');
  assert(/Лучший по «Токенов ответа в секунду»: @llm\.maxSeqs=32\./.test(main([...args, '--best', 'tokPerSec:high'])));
});
ok('sweep: основание «assumed», если правка хотя бы одной строки сбросила калибровку', () => {
  const d = tmp(), f = path.join(d, 'cal.json');
  fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(S('gateway.json'), 'utf8')), basis: 'calibrated' }));
  const args = ['--seeds', '1', '--duration', '10', '--warmup', '0', '--metrics', 'okShare'];
  assert.strictEqual(J('sweep', f, '--vary', '@llm.decodeTps=60,70', ...args).basis, 'assumed');
  assert.strictEqual(J('sweep', f, '--vary', '@llm.decodeTps=60', ...args).basis, 'calibrated', 'значение уже такое');
  assert(/Основание чисел: условно\..*В файле указано «откалибровано», но сценарий для прогона изменён\./.test(main(['sweep', f, '--vary', '@llm.decodeTps=60,70', ...args])));
});
ok('sweep --csv: поля с запятыми и кавычками в кавычках, число полей в строках одинаковое', () => {
  const csv = main(['sweep', S('gateway.json'), '--vary', 'traffic=1', '--metrics', 'okShare,tpot50,tpot95', '--csv', '--seeds', '1', '--duration', '60']);
  const parse = (line) => { const out = []; let cur = '', q = false; for (let i = 0; i < line.length; i++) { const c = line[i]; if (q) { if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; } else if (c === '"') q = true; else if (c === ',') { out.push(cur); cur = ''; } else cur += c; } out.push(cur); return out; };
  const [hd, row] = csv.split('\n');
  assert.deepStrictEqual(parse(hd), ['traffic', 'Успешных, %', 'TPOT p50, мс на токен', 'TPOT p95, мс на токен']);
  assert.strictEqual(hd, 'traffic,"Успешных, %","TPOT p50, мс на токен","TPOT p95, мс на токен"');
  assert.strictEqual(parse(row).length, 4); assert(/^1,100\.00,[\d.]+,[\d.]+$/.test(row), 'значения без кавычек, как раньше: ' + row);
  assert.strictEqual(csvLine(['a"b', 'x\ny', 'plain', '≥ 4']), '"a""b","x\ny",plain,≥ 4');
});
ok('sweep --csv: need — сырое число без «≥», а need_lower_bound — последней колонкой, после SLO', () => {
  const csvParse = (line) => { const out = []; let cur = '', q = false; for (let i = 0; i < line.length; i++) { const c = line[i]; if (q) { if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; } else if (c === '"') q = true; else if (c === ',') { out.push(cur); cur = ''; } else cur += c; } out.push(cur); return out; };
  const args = [S('gateway.json'), '--vary', 'traffic=1,4', '--seeds', '1', '--duration', '60'];
  const [hd, ...rows] = main(['sweep', ...args, '--metrics', 'okShare,need', '--slo', 'okShare>=99', '--csv']).split('\n').map(csvParse);
  assert.deepStrictEqual(hd, ['traffic', 'Успешных, %', 'Нужно нод при пороге', 'SLO', 'need_lower_bound']);
  const doc = J('sweep', ...args, '--metrics', 'okShare,need', '--slo', 'okShare>=99');
  assert.deepStrictEqual(rows.map((r) => [r[2], r[4]]), doc.rows.map((r) => [r.mean.need == null ? '' : String(r.mean.need), String(r.needAtLeast)]));
  assert(rows.some((r) => r[4] === 'true') && rows.some((r) => r[4] === 'false'), 'при четырёхкратном трафике пул упирается: ' + JSON.stringify(rows));
  assert(rows.every((r) => !r[2].includes('≥')), JSON.stringify(rows));
  const plain = main(['sweep', ...args, '--csv']).split('\n').map(csvParse);
  assert.strictEqual(plain[0][plain[0].length - 1], 'need_lower_bound', 'need входит в метрики по умолчанию');
  assert(plain.slice(1).every((r) => r.length === plain[0].length));
  const none = main(['sweep', ...args, '--metrics', 'okShare', '--csv']).split('\n')[0];
  assert.strictEqual(none, 'traffic,"Успешных, %"', 'без need колонки прежние');
});
ok('кейсы держатся', () => { resetExit(); const r = J('case', 'check', C()); assert(r.ok && r.cases.length >= 3); assert.strictEqual(lastExit(), 0); });
ok('правка модели ломает эталон, и это видно', () => {
  const d = copyCase('timestamp-in-prompt'), f = path.join(d, 'scenario.json'), g = JSON.parse(fs.readFileSync(f, 'utf8'));
  for (const x of g.nodes) if (x.type === 'llm') x.p.decodeTps = 30; fs.writeFileSync(f, JSON.stringify(g));
  resetExit(); const r = J('case', 'run', d); assert(!r.ok && r.goldenOk === false); assert.strictEqual(lastExit(), 1); resetExit();
});
ok('метку «откалибровано» нельзя поставить руками', () => {
  const d = copyCase('timestamp-in-prompt'), f = path.join(d, 'scenario.json'), g = JSON.parse(fs.readFileSync(f, 'utf8'));
  g.basis = 'calibrated'; fs.writeFileSync(f, JSON.stringify(g));
  resetExit(); const r = J('case', 'run', d); assert(!r.ok && r.proof.length === 1); resetExit();
});
ok('calibrate ставит основание, ручная правка модели его снимает', () => {
  const f = path.join(tmp(), 's.json'); fs.copyFileSync(S('gateway.json'), f);
  main(['calibrate', '--obs', E('observed-node.json'), '--apply', f]);
  assert.strictEqual(JSON.parse(fs.readFileSync(f, 'utf8')).basis, 'calibrated');
  assert.strictEqual(J('run', f, '--seeds', '1', '--duration', '30').basis, 'calibrated');
  assert.strictEqual(J('run', f, '--seeds', '1', '--duration', '30', '--set', '@llm.decodeTps=10').basis, 'assumed');
  assert.strictEqual(J('run', f, '--seeds', '1', '--duration', '30', '--set', 'traffic=1.5').basis, 'calibrated');
});
ok('backtest --mark не ставит метку без калибровки и без схождения', () => {
  const f = path.join(tmp(), 's.json'); fs.copyFileSync(S('gateway.json'), f);
  assert(/не ставлю/.test(J('backtest', f, '--obs', E('observed-window.json'), '--seeds', '1', '--mark').mark));
  assert.strictEqual(JSON.parse(fs.readFileSync(f, 'utf8')).basis, 'assumed');
});

/* ---------- общие часы трасс ---------- */
const traceRow = (t) => (typeof t === 'object' ? t : { ts: t, prompt_tokens: 100, completion_tokens: 2 });
// по клиенту на файл; files — списки отметок времени; clock — значение cfg.traceClock (undefined — поля нет)
function clockScenario(clock, files, order = files.map((_, i) => i)) {
  const d = tmp();
  const sources = files.map((rows, i) => {
    const file = `c${i}.jsonl`;
    fs.writeFileSync(path.join(d, file), rows.map((t) => JSON.stringify(traceRow(t))).join('\n'));
    return { id: 's' + i, type: 'source', name: 'Клиент ' + i, x: 0, y: 100 * i, p: {}, trace: file };
  });
  const cfg = { thr: 75 };
  if (clock !== undefined) cfg.traceClock = clock;
  const g = {
    dir: 'h', basis: 'assumed', cfg,
    nodes: [...order.map((i) => sources[i]), { id: 'l', type: 'llm', name: 'LLM', x: 300, y: 0, p: {} }],
    edges: sources.map((x) => ({ from: x.id, to: 'l' })),
  };
  const f = path.join(d, 'scenario.json');
  fs.writeFileSync(f, JSON.stringify(g));
  return f;
}
function arrivals(f, sec, ...extra) {
  return J('run', f, '--seeds', '1', '--warmup', '0', '--duration', String(sec), ...extra).mean.arr;
}
const in60and180 = (f) => [arrivals(f, 60), arrivals(f, 180)];

ok('traceClock=shared: два файла со сдвигом 120 с идут по общим часам', () => {
  assert.deepStrictEqual(in60and180(clockScenario('shared', [[1000], [1120]])), [1, 2]);
});
ok('traceClock: per-file и отсутствие поля сохраняют отсчёт от начала каждого файла', () => {
  for (const c of ['per-file', undefined]) {
    assert.deepStrictEqual(in60and180(clockScenario(c, [[1000], [1120]])), [2, 2], String(c));
  }
});
ok('traceClock: один файл с событиями 1000 и 1120 одинаков в любом режиме', () => {
  for (const c of ['shared', 'per-file', undefined]) {
    assert.deepStrictEqual(in60and180(clockScenario(c, [[1120, 1000]])), [1, 2], String(c));
  }
});
ok('traceClock=shared: порядок клиентов в графе не влияет на начало отсчёта', () => {
  assert.deepStrictEqual(in60and180(clockScenario('shared', [[1000], [1120]], [1, 0])), [1, 2]);
});
ok('traceClock=shared: нечисловое время строки пропускается и не сбивает общий ноль', () => {
  const bad = { t: 'oops', prompt_tokens: 100, completion_tokens: 2 };
  const f = clockScenario('shared', [[bad, 1000], [1120]]);
  assert.deepStrictEqual(in60and180(f), [1, 2]);
  const r = J('run', f, '--seeds', '1', '--warmup', '0', '--duration', '60');
  assert(r.warnings.some((w) => /c0\.jsonl: пропущено некорректных строк: 1.*строка 1: t/.test(w)), r.warnings.join('\n'));
});
ok('traceClock: встроенный в сценарий массив trace идёт как есть, без сдвига к нулю', () => {
  for (const clock of [undefined, 'shared']) {
    const f = clockScenario(clock, [[1000]]), g = JSON.parse(fs.readFileSync(f, 'utf8'));
    g.nodes.push({ id: 'inline', type: 'source', name: 'Встроенная запись', x: 0, y: 300, p: {}, trace: [{ t: 90, prompt: 100, out: 2 }] });
    g.edges.push({ from: 'inline', to: 'l' });
    fs.writeFileSync(f, JSON.stringify(g));
    assert.deepStrictEqual([arrivals(f, 60), arrivals(f, 120)], [1, 2], String(clock));
  }
});
ok('embedded traces normalize valid requests, preserve ties and reject the entire invalid input', () => {
  const T = require('../types.js');
  const f = clockScenario('shared', [[0]]), graph = JSON.parse(fs.readFileSync(f, 'utf8'));
  const source = graph.nodes[0];
  const rows = [
    { t: '12.5', prompt: '8', out: '2', prefix: 'π', session: 3, shared: '4', extra: 'note' },
    { t: 1, prompt: 9, out: 2, session: 'first' },
    { t: 1, prompt: 2, out: 1, session: 'second' },
  ];
  source.trace = rows;
  const expected = [rows[1], rows[2], { ...rows[0], t: 12.5, prompt: 8, out: 2, shared: 4 }];
  assert.deepStrictEqual(T.exportScenario(T.sanitize(graph)).nodes[0].trace, expected);
  fs.writeFileSync(f, JSON.stringify(graph));
  const run = J('run', f, '--seeds', '1');
  assert.strictEqual(run.mean.arr, 3);
  assert.strictEqual(run.duration, 43);
  assert(main(['check', f]).includes('встроенная запись трафика, запросов: 3, последнее поступление: 12.5 с'));
  for (const invalid of [null, {}, [], { t: -1, prompt: 1, out: 1 }, { t: true, prompt: 8, out: 2 },
    { t: 1, prompt: [], out: 1 }, { t: 1, prompt: 2, out: 0 }, { ...rows[1], shared: 'oops' },
    { ...rows[1], session: {} }, { ...rows[1], prefix: [] }]) {
    source.trace = [rows[0], invalid, rows[1]];
    assert.throws(() => T.sanitize(graph), /строка trace № 2/);
  }
  fs.writeFileSync(f, JSON.stringify(graph));
  const cli = path.join(__dirname, '..', 'cli.js');
  for (const lang of ['en', 'ru']) {
    const result = require('child_process').spawnSync(process.execPath, [cli, '--lang', lang, 'run', f, '--json'], { encoding: 'utf8' });
    assert.strictEqual(result.status, 2);
    assert.strictEqual(result.stdout, '');
    assert.match(result.stderr, lang === 'en' ? /trace row 2: prefix must/ : /строка trace № 2: prefix/);
  }
  for (const invalid of [false, '', 0, {}, null]) {
    source.trace = invalid;
    assert.throws(() => T.sanitize(graph), /путём к файлу или массивом/);
  }
});
ok('an explicit empty trace replays zero requests in a file and in a scenario', () => {
  const f = clockScenario('shared', [[], [120]]);
  const graph = JSON.parse(fs.readFileSync(f, 'utf8'));
  fs.writeFileSync(path.join(path.dirname(f), 'c0.jsonl'), '[]');
  assert.strictEqual(arrivals(f, 1), 1, 'empty file contributes no timestamps to the shared origin');
  graph.nodes[1].trace = [];
  fs.writeFileSync(f, JSON.stringify(graph));
  const run = J('run', f, '--seeds', '1');
  assert.strictEqual(run.mean.arr, 0);
  assert.strictEqual(run.duration, 30);
  assert.strictEqual(run.warmup, 0);
  const check = main(['check', f]);
  assert.strictEqual((check.match(/запросов нет/g) || []).length, 2);
  assert(!check.includes('undefined'));
});
ok('file traces diagnose invalid JSON arrays and malformed rows without a native exception', () => {
  const f = clockScenario(undefined, [[]]), trace = path.join(path.dirname(f), 'c0.jsonl');
  fs.writeFileSync(trace, '[{"t":0');
  assert.throws(() => main(['check', f]), /c0\.jsonl: в файле трафика некорректный массив JSON/);
  fs.writeFileSync(trace, '\n\n{bad}');
  assert.throws(() => main(['check', f]), /c0\.jsonl, строка 3: не JSON/);
  fs.writeFileSync(trace, JSON.stringify([null, { ...traceRow(10), shared_tokens: {} }, traceRow(20)]));
  const run = J('run', f, '--seeds', '1');
  assert.strictEqual(run.mean.arr, 1);
  assert.match(run.warnings.join(' '), /пропущено некорректных строк: 2.*строка 1: нужен объект/);
});
ok('traceClock=shared: длительность по умолчанию — до последнего запроса на общей шкале', () => {
  const r = J('run', clockScenario('shared', [[1000], [1120]]), '--seeds', '1');
  assert.strictEqual(r.duration, 150);
  assert.strictEqual(r.mean.arr, 2);
  assert.strictEqual(J('run', clockScenario('per-file', [[1000], [1120]]), '--seeds', '1').duration, 30);
});
ok('traceClock=shared: traffic масштабирует уже общую шкалу', () => {
  const f = clockScenario('shared', [[1000], [1120]]);
  assert.deepStrictEqual([arrivals(f, 50, '--set', 'traffic=2'), arrivals(f, 90, '--set', 'traffic=2')], [1, 2]);
});
ok('traceClock: опечатка видна в check и run, прогон идёт по файлам', () => {
  const f = clockScenario('shard', [[1000], [1120]]), txt = main(['check', f]);
  assert(/traceClock.*shared \| per-file.*"shard"/.test(txt), txt);
  assert(J('run', f, '--seeds', '1', '--duration', '60').warnings.some((w) => /traceClock/.test(w)));
  assert.strictEqual(arrivals(f, 60), 2);
});
ok('traceClock: пустой файл по-прежнему ошибка с именем файла', () => {
  const f = clockScenario('shared', [[1000], [1120]]);
  fs.writeFileSync(path.join(path.dirname(f), 'c1.jsonl'), '{"ts":5}\n');
  assert.throws(() => main(['run', f, '--seeds', '1']), /c1\.jsonl: ни одной годной строки/);
});
ok('traceClock и пути трасс переживают перезапись сценария через CLI', () => {
  const f = clockScenario('shared', [[1000], [1120]]);
  main(['calibrate', '--obs', E('observed-node.json'), '--apply', f]);
  const g = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.strictEqual(g.cfg.traceClock, 'shared');
  assert.deepStrictEqual(g.nodes.filter((x) => x.type === 'source').map((x) => x.trace), ['c0.jsonl', 'c1.jsonl']);
  const h = clockScenario(undefined, [[1000], [1120]]);
  main(['calibrate', '--obs', E('observed-node.json'), '--apply', h]);
  assert(!('traceClock' in JSON.parse(fs.readFileSync(h, 'utf8')).cfg), 'поле не появляется само');
});
ok('traceClock и пути трасс переживают общий сериализатор сценария (CLI и редактор)', () => {
  const T = require('../types.js');
  const raw = JSON.parse(fs.readFileSync(clockScenario('shared', [[1000], [1120]]), 'utf8'));
  const out = T.exportScenario(T.sanitize(raw));
  assert.strictEqual(out.cfg.traceClock, 'shared');
  assert.deepStrictEqual(out.nodes.filter((x) => x.type === 'source').map((x) => x.trace), ['c0.jsonl', 'c1.jsonl']);
  assert.deepStrictEqual(T.exportScenario(T.sanitize(out)), out, 'повторный круг ничего не меняет');
  assert(!('traceClock' in T.exportScenario(T.sanitize({ nodes: [] })).cfg));
});
ok('встроенный массив trace переживает общий сериализатор, путь к файлу — тоже', () => {
  const T = require('../types.js');
  const rows = [{ t: 0, prompt: 100, out: 2, prefix: 0 }, { t: 5, prompt: 100, out: 2, prefix: 1 }];
  const raw = { nodes: [{ id: 's', type: 'source', p: {}, trace: rows }, { id: 'f', type: 'source', p: {}, trace: 'c.jsonl' }, { id: 'l', type: 'llm', p: {} }], edges: [{ from: 's', to: 'l' }, { from: 'f', to: 'l' }] };
  const out = T.exportScenario(T.sanitize(raw));
  assert.deepStrictEqual(out.nodes.map((x) => x.trace), [rows, 'c.jsonl', undefined]);
  assert.deepStrictEqual(T.exportScenario(T.sanitize(out)), out);
  const f = clockScenario('shared', [[1000], [1120]]), g = JSON.parse(fs.readFileSync(f, 'utf8'));   // CLI: файл прочитан, в выгрузке снова путь
  g.nodes.push({ id: 's9', type: 'source', name: 'Встроенный', x: 0, y: 900, p: {}, trace: rows }); g.edges.push({ from: 's9', to: 'l' }); fs.writeFileSync(f, JSON.stringify(g));
  main(['calibrate', '--obs', E('observed-node.json'), '--apply', f]);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(f, 'utf8')).nodes.filter((x) => x.type === 'source').map((x) => x.trace), ['c0.jsonl', 'c1.jsonl', rows]);
});
ok('traceClock описан в schema', () => assert(/`cfg\.traceClock`.*shared.*per-file/s.test(main(['schema']))));
ok('кейс replica-prefix-cache: публичный case run даёт по три поступления и доли кэша 160/300 и 80/300', () => {
  const cli = path.join(__dirname, '..', 'cli.js');
  for (const at of [() => C('replica-prefix-cache'), () => copyCase('replica-prefix-cache')]) {
    const dir = at();   // и из репозитория, и из отдельной копии папки
    const p = require('child_process').spawnSync(process.execPath, [cli, 'case', 'run', dir, '--json'], { encoding: 'utf8' });
    assert.strictEqual(p.status, 0, p.stderr || p.stdout);
    const r = JSON.parse(p.stdout);
    assert.strictEqual(r.a.arr, 3, 'A: три поступления'); assert.strictEqual(r.b.arr, 3, 'B: три поступления');
    assert(Math.abs(r.a.hit - 160 / 300) < 1e-9, 'A: доля кэша ' + r.a.hit);
    assert(Math.abs(r.b.hit - 80 / 300) < 1e-9, 'B: доля кэша ' + r.b.hit);
    assert(r.ok && r.goldenOk === true && r.claims.length > 0 && r.claims.every((q) => q.ok), JSON.stringify(r.claims));
  }
  // механизм B: первая реплика получает запросы 1 и 3 (80 из 200 из кэша), вторая — только холодный запрос 2
  const llm = J('run', C('replica-prefix-cache/scenario.json'), '--set', 'pool:@llm=2', '--seeds', '1', '--duration', '18', '--warmup', '0').nodes.filter((x) => x.type === 'llm');
  assert.deepStrictEqual(llm.map((x) => +x.hit.toFixed(9)), [0.4, 0]);
  assert(Math.abs(llm[0].rps - 2 * llm[1].rps) < 1e-9, llm.map((x) => x.rps).join(' '));
  assert(/`shared` \(токенов общего префикса[^\n]*\(\.\.\/cases\/replica-prefix-cache\/README\.md\)/.test(main(['schema'])), 'schema ссылается на кейс рядом с shared');
  assert(fs.existsSync(C('replica-prefix-cache/README.md')));
});
console.log(`\nВсё в порядке: ${n} проверок.`);
