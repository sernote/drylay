'use strict';
// Every command the CLI accepts, in the order it lists them: arguments, flags with their values and defaults, output
// formats and the files it may write, and the words the human help uses for them. cli.js validates arguments against
// this table, cli/help.js renders the help from it and schema --json describes it. -o/--out and -h/--help apply to every
// command and are listed once in GLOBAL.
//   flag      kind 'bool' takes no value, 'value' takes one, 'multi' takes one each time it is repeated
//   writes    {always, target} a file written on every successful call, {flag, target} one written only with that flag
//   agent     how the command answers with --format agent-v1: {format, flags, result, ...} lists the flags accepted only
//             together with that format, the fields of its result and what else the command declares for it, such as
//             its limits; {format, available: false, reason} says it does not answer that way yet; absent, the command
//             refuses the format. The human help lists none of these.
// The help of a flag says where the human help lists it:
//   absent                          on its command's line under the command options
//   {section, row?, text?}          once, as a row of the shared 'run' or 'output' section; the row defaults to the flag
//                                   and its value, the text to the description
//   false                           nowhere
// The help of a command is {order?, usage?, text?, options?} or false. Commands sort by order (default 1), then as here;
// commands of one family with the same text share a row. Usage defaults to the name and the arguments, text to the
// summary. options is the command's line under the command options; its flags not named there follow it.
// In help templates {--key} is that flag of the command or the section, {-o} a global alias, {name} the command, {args}
// its arguments and {commands} the commands that accept the flag. A name no flag has stops the help.
const { msg } = require('./message.js');
const { STEP } = require('../sim.js');
const { LIMITS } = require('../experiments/capacity.js');
const { LIMITS: REVIEW_LIMITS, DEMO } = require('../experiments/review-plan.js');
const { CLAIM_AGGREGATION } = require('../experiments/cases.js');

const freeze = (x) => { if (x && typeof x === 'object') { for (const v of Object.values(x)) freeze(v); Object.freeze(x); } return x; };
const flag = (key, kind, description, o = {}) => ({ key, flag: '--' + key, kind, description, ...o });
const value = (key, placeholder, description, o) => flag(key, 'value', description, { value: placeholder, ...o });
const multi = (key, placeholder, description, o) => flag(key, 'multi', description, { value: placeholder, repeatable: true, ...o });
const bool = (key, description, o) => flag(key, 'bool', description, o);
const run = (help = {}) => ({ help: { section: 'run', ...help } });

const GLOBAL = freeze([
  value('out', msg("file"), msg("Write the output to this file instead of standard output"), { alias: '-o', help: { section: 'output', text: msg("Write output to a file (all commands)") } }),
  bool('help', msg("Show the command list"), { alias: '-h', help: false }),
]);
const json = bool('json', msg("Machine-readable output"), { help: { section: 'output', text: msg("Machine-readable output for {commands}") } });
const RUN = (seeds = 5) => [
  value('duration', '600|10m|1h|1d', msg("Measurement window in seconds, or with m, h or d. A daily profile defaults to one compressed day, a trace to its length plus 30 s"), { default: 600, unit: 's',
    ...run({ text: msg("Measurement window. The default is 600 s, one compressed day for daily traffic, or the trace duration for a recording") }) }),
  value('warmup', '60', msg("Warmup excluded from measurement. A daily profile or a trace defaults to 0"), { default: 60, unit: 's', ...run({ text: msg("Warmup excluded from measurement") }) }),
  value('seed', '7', msg("First seed"), { default: 7, ...run() }),
  value('seeds', String(seeds), msg("Number of independent runs, seeds seed…seed+seeds−1"), { default: seeds, ...run({ row: '{--seeds} 5 {--seed} 7', text: msg("Number of independent runs and first seed") }) }),
  multi('set', 'node.key=value', msg("Scenario override: \"node.parameter=value\", \"traffic=1.5\", \"pool:@llm=6\" or \"cfg.thr=80\""),
    run({ row: msg("{--set} \"node.key=value\""), text: msg("Repeatable override. Examples: \"traffic=1.5\", \"pool:@llm=6\", \"cfg.thr=80\"") })),
  multi('event', 'second:action:node[:seconds]', msg("Failure or load event after the given second of measurement"),
    run({ row: '{--event} "120:kill:LLM-2"', text: msg("Inject a failure after 120 seconds. Repeatable") })),
];
const slo = (o) => value('slo', 'ttft95<=1.5,okShare>=99.5', msg("Conditions on metrics, comma-separated. Scope to one client with source:<name>.<metric>"), o);
const out = { flag: GLOBAL[0].alias, target: msg("the file named after -o, instead of standard output") };
const markdown = { id: 'markdown', default: true }, asJson = { id: 'json', flag: '--json' };
const scenario = [{ name: 'scenario', required: true }];

const op = (name, summary, args, flags, formats, writes = [], help = {}, extra = {}) => ({ id: name.replace(' ', '.'), name, summary, args, flags, formats, writes: [...writes, out], help, ...extra });
// One versioned JSON document on standard output. A report file is written only when named, never an input.
const AGENT_FLAGS = [
  value('format', 'agent-v1', msg("Answer with one versioned JSON document on standard output"), { values: ['agent-v1'],
    help: { section: 'output', text: msg("One versioned JSON document on standard output, errors included, for {commands}") } }),
  value('report-file', 'file', msg("With --format agent-v1, also write the detailed result, the recipe and the full record to this file. It may not be one of the inputs"),
    { help: { section: 'output', text: msg("With {--format} agent-v1, also write the full record to this file, never to an input") } }),
];
const agentFormat = { id: 'agent-v1', flag: '--format agent-v1' };
const agent = (o, result, { flags = [], ...more } = {}) => ({ ...o, formats: [...o.formats, agentFormat], writes: [...o.writes, { flag: '--report-file', target: msg("the file named after --report-file, beside the answer on standard output") }],
  agent: { format: agentFormat.id, flags: [...AGENT_FLAGS, ...flags], result, ...more } });
// capacity in agent-v1: a bounded search of pool sizes or traffic multipliers, whose result says what it checked.
// --node-range is a flag of capacity in every format.
const CAPACITY = {
  limits: { nodes: { min: LIMITS.minNodes, max: LIMITS.maxNodes }, pairs: LIMITS.pairs, steps: LIMITS.steps, stepSeconds: STEP, samples: LIMITS.samples },
  outcomes: { nodes: ['minimum', 'feasible', 'incomplete', 'infeasible'], traffic: ['bracketed', 'no_failure_observed', 'no_pass_observed', 'incomplete'] },
};
const OPERATIONS = freeze([
  agent(op('run', msg("Run a scenario and report cost, latency, load and per-node metrics"), scenario, [...RUN(), json], [markdown, asJson], [],
    { usage: msg("{name} <scenario>"), text: msg("Report cost, latency, load and per-node metrics") }), ['window', 'seeds', 'metrics', 'needAtLeast', 'errors', 'nodes', 'even']),
  agent(op('compare', msg("Compare variants A and B on the same traffic and seeds"), [{ name: 'a', required: true }, { name: 'b', required: false }],
    [...RUN(), multi('set-b', 'node.key=value', msg("Override for variant B only, after the --set overrides")), slo(), json], [markdown, asJson], [],
    { usage: '{name} <A> [B] [{--set-b} ...]', text: msg("Compare variants on the same traffic"), options: msg("{--set-b} \"override\" (variant B), {--slo} \"ttft95<=1.5,okShare>=99.5\"") },
    { conditions: 'mean' }),
  ['window', 'seeds', 'metrics', 'annualEffect', 'volumeDiffers', 'slo']),
  op('sweep', msg("Run every combination of the varied parameters"), scenario,
    [...RUN(), multi('vary', 'target=v1,v2|from:to:step', msg("Values of one override target"), { required: true }), slo(),
      value('metrics', 'ttft95,perReq', msg("Metric keys in the table"), { default: 'okShare,ttft95,e2e95,perReq,perHour,util,peak,need' }),
      value('best', 'perReq', msg("Metric that picks the best variant, among those meeting --slo. A metric with no better direction needs :high or :low, e.g. tokPerSec:high"), { default: 'perReq' }), json, bool('csv', msg("CSV table"))],
    [markdown, asJson, { id: 'csv', flag: '--csv' }], [],
    { usage: msg("{name} <scenario> {--vary} ..."), text: msg("Sweep parameter combinations"), options: msg("{--vary} ... (repeatable), {--slo}, {--metrics} ttft95,perReq, {--best} perReq[:high|:low], {--csv}") },
    { conditions: 'every_seed' }),
  agent(op('capacity', msg("Find the traffic limit or the minimum pool size that meets the conditions on every seed"), scenario,
    [...RUN(3), slo({ required: true }), value('find', 'traffic|nodes', msg("traffic finds the traffic multiplier, nodes the minimum pool size"), { default: 'traffic', values: ['traffic', 'nodes'] }),
      value('pool', '@llm', msg("Pool selector for --find nodes"), { default: '@llm' }), value('traffic', '2', msg("Traffic multiplier for --find nodes"), { default: 1 }),
      value('node-range', 'MIN:MAX', msg("With --find nodes, check every pool size from MIN up to MAX, whole numbers from {0} to {1}, and stop at the first one that meets the conditions on every seed: the proven minimum of the range", LIMITS.minNodes, LIMITS.maxNodes)), json],
    [markdown, asJson], [],
    { usage: msg("{name} <scenario> {--slo} ..."), text: msg("Find the traffic limit or minimum pool size"),
      options: msg("{--slo} (required), {--find} traffic|nodes. For nodes, use {--pool} \"@llm\", {--traffic} 2 and {--node-range} 1:8 to check every size from 1 to 8") },
    { conditions: 'every_seed' }),
  ['find', 'pool', 'traffic', 'current', 'baseRps', 'seeds', 'conditions', 'search', 'budget', 'tested'], CAPACITY),
  agent(op('review', msg("Check B against targets on every seed and required load"), [{ name: 'a', required: false }, { name: 'b', required: false }],
    [...RUN(3), multi('set-b', 'node.key=value', msg("Override for variant B only, after the --set overrides")), slo(),
      value('loads', '0.5,1', msg("Required traffic multipliers in increasing order. Replaces the whole load list unless --stress is given"), { default: '1' }),
      value('stress', '1.5,2', msg("Extra loads to observe without blocking B")),
      bool('demo', msg("GPU → API, $25/h. Required 1× and 1.5×. Stress 0.5× and 2×")),
      bool('add-replica', msg("Add one LLM replica to B. Insert a router for a direct call")),
      value('spec', 'file', msg("Recompute an exported review plan instead of reading A and B")),
      bool('export-plan', msg("Print both scenarios and settings as JSON without running them. Includes embedded traffic")),
      bool('link', msg("Include a browser link containing both scenarios, embedded traffic and settings")),
      value('base', 'https://tools.example/drylay/', msg("Editor address for --link")), json],
    [markdown, asJson, { id: 'drylay-review', flag: '--export-plan' }], [],
    { usage: '{name} [A] [B] [{--demo}]', text: msg("Check B under load on every seed. Try --demo"),
      options: msg("B, {--set-b} or {--add-replica}, {--slo}, {--loads} 1, {--stress} 1.5,2. {--demo} or {--spec} file. {--export-plan} or {--link} [{--base} URL]. Exit 0 pass, 1 fail, 2 invalid input, 3 no measurement") },
    { conditions: 'every_seed_required_load' }),
  ['verdict', 'trafficMatched', 'conditions', 'points', 'changes', 'omittedChanges'],
  { limits: REVIEW_LIMITS, demo: DEMO, optionalResult: { link: '--link' }, exitCodes: { pass: 0, fail: 1, error: 2, missing: 3 },
    inputs: [['a', 'b', '--slo'], ['a', '--set-b', '--slo'], ['a', '--add-replica', '--slo'], ['--demo'], ['--spec']],
    conditions: { units: 'stored metric units, ratios as fractions', sourceIds: ['a', 'b'], decision: 'every B seed at every required load' },
    points: { passed: ['a', 'b'], checks: 'B in conditions order', margin: 'positive inside target, in metric units',
      successDrop: 'optional largest success drop on the same seed, a and b as fractions, client ID and name when scoped', stress: 'advisory' },
    replay: { replace: ['--loads', '--stress', '--seed', '--seeds'], from: 'error.replay', inputs: 'recipe.inputs', detailed: '--report-file',
      deriveField: 'recipe.variants[].derive', derive: { '--add-replica': 'add-replica' } } }),
  op('calibrate', msg("Fit LLM node parameters to measurements"), [],
    [value('obs', 'observed-node.json', msg("Node measurements in Drylay format or a GuideLLM benchmarks.json report"), { required: true }),
      value('apply', 'scenario.json', msg("Scenario that receives the fitted parameters and calibrated evidence")),
      value('node', '@llm', msg("Nodes of the scenario to calibrate"), { default: '@llm' }), json],
    [markdown, asJson], [{ flag: '--apply', target: msg("the scenario named after --apply, or the -o file") }],
    { usage: msg("{name} {--obs} <observations>"), text: msg("Fit node parameters to measurements"), options: msg("{--obs} <file>, {--apply} <scenario>, {--node} \"@llm\"") }),
  op('backtest', msg("Compare a simulated window with observations"), scenario,
    [...RUN(), value('obs', 'observed-window.json', msg("Observed metrics, replica windows, or a vLLM Prometheus matrix. See examples/observed-window.json and docs/VLLM.md"), { required: true }),
      bool('mark', msg("Mark the scenario validated when the calibrated model matches within 15 %")), json],
    [markdown, asJson], [{ flag: '--mark', target: msg("the scenario file, only when the backtest validates it") }],
    { usage: msg("{name} <scenario> {--obs} <file>"), text: msg("Compare simulation with observations"),
      options: msg("{--obs} <file>, {--mark}. Observations accept metrics and/or replica windows. See node cli.js schema") }),
  op('share', msg("Print a link that opens the scenario in the browser editor of this edition. Trace files stay local: the link names their paths"), scenario,
    [value('base', 'https://tools.example/drylay/', msg("Address of the editor page the link opens, instead of the address of this edition")),
      multi('set', 'node.key=value', msg("Override for the shared scenario (or variant A with --set-b)")),
      multi('set-b', 'node.key=value', msg("Override for variant B: embeds an A/B comparison in the link"))], [{ id: 'text', default: true }], [],
    { usage: msg("{name} <scenario>"), text: msg("Print a browser link that opens the scenario"), options: msg("{--base} <address of an editor page>, {--set} \"override\", {--set-b} \"override\"") }),
  // The machine catalog is for agents: the human help names the command, not these flags.
  op('schema', msg("Describe the scenario format; with --json, the operations and one topic at a time"), [],
    [{ ...json, help: false }, value('topic', 'command.capacity', msg("One topic: command.<id>, node.<type> or metric.<key>"), { help: false })], [markdown, asJson], [],
    { order: 0, text: msg("Show the scenario format, node types and parameters") }),
  op('init', msg("Print a scenario from a template"), [{ name: 'template', required: true, values: ['platform', 'gateway', 'rag', 'agent', 'day'] }],
    [bool('force', msg("With -o, replace an existing file. Without it, init refuses a path that is taken"))], [{ id: 'json', default: true }], [],
    { order: 0, usage: '{name} {args} {-o} f', text: msg("Create a scenario from a template") }),
  agent(op('check', msg("Validate a scenario and report what traffic cannot reach"), scenario, [], [markdown], [],
    { order: 0, usage: msg("{name} <scenario>"), text: msg("Validate a scenario") }), ['nodes', 'edges', 'events', 'diagnostics', 'traces']),
  op('help', msg("Show the command list"), [], [], [{ id: 'text', default: true }], [], false),
  op('case list', msg("List the bundled cases: name, claimed evidence, title and question"), [], [json], [markdown, asJson], [],
    { text: msg("List the bundled cases") }),
  agent(op('case run', msg("Run a local or bundled case and check its claims"), [{ name: 'case', required: true }], [json], [markdown, asJson], [],
    { usage: msg("{name} <directory or slug>"), text: msg("Run a local or bundled case, e.g. timestamp-in-prompt") }),
  ['title', 'question', 'ok', 'window', 'seeds', 'variants', 'claims', 'golden', 'evidence'],
  { claims: { aggregation: CLAIM_AGGREGATION, note: msg("A claim checks one number per variant: the mean of the metric over the seeds. a and b check that mean, ratio checks B / A and diff checks B − A of the means. A claim can pass while one seed is worse. To require every seed on one variant, read min and max in result.variants or use capacity --slo. A ratio or a difference on every seed needs the pair of each seed: run the case once per seed with run.seeds 1") } }),
  op('case record', msg("Run a case and record its baseline"), [{ name: 'case', required: true }], [json], [markdown, asJson],
    [{ always: true, target: msg("case.json in the case directory") }], { text: msg("Record a baseline, check cases, or create a case") }),
  op('case check', msg("Check every case in a directory, cases by default"), [{ name: 'directory', required: false }], [json], [markdown, asJson], [],
    { text: msg("Record a baseline, check cases, or create a case") }),
  op('case new', msg("Create a case directory from a scenario"), [{ name: 'directory', required: true }],
    [value('from', 'scenario.json', msg("Scenario to copy into the case, the bundled gateway by default"))], [{ id: 'text', default: true }],
    [{ always: true, target: msg("a new directory with scenario.json, case.json and README.md") }],
    { text: msg("Record a baseline, check cases, or create a case"), options: msg("{--from} <scenario>") }),
  op('skill install', msg("Install the bundled agent skill into .claude/skills and .agents/skills in the current directory"), [],
    [bool('force', msg("Overwrite existing skill files that differ from this package"))], [{ id: 'text', default: true }],
    [{ always: true, target: msg("SKILL.md under .claude/skills/ and .agents/skills/ in the current directory") }],
    { order: 0, text: msg("Install the agent skill for Claude Code, Codex and Cursor") }),
]);

module.exports = { OPERATIONS, GLOBAL, AGENT_FLAGS };
