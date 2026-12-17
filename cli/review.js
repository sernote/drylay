"use strict";
// All file and process concerns of "review". The board uses the identical experiment and PR note.
const path = require("path");
const { t } = require("../i18n.js");
const { msg, die } = require("./message.js");
const { loadCase } = require("./case-files.js");
const { loadMeasured, readJSON, track } = require("./load-scenario.js");
const share = require("./share.js");
const { DEMO, ReviewError, settings, invalid } = require("../experiments/review-plan.js");
const { review } = require("../experiments/review.js");
const { addReplica } = require("../experiments/review-replicas.js");
const { readPlan, makePlan, linkDocument, validateScenario } = require("../review/portable.js");
const { markdown, warnings, headline, focus, shortChanges } = require("../review/report.js");

function readPair(pos, opt, { dur, parseEvents, withSets }) {
  if (opt["add-replica"] && (pos.length !== 1 || opt.demo || opt.spec != null || opt["set-b"]))
    invalid("--add-replica", msg("Use --add-replica with A only. Omit B, --set-b, --demo and --spec."), "flag_not_applicable");
  if (pos.length > 2 || (opt.demo && opt.spec != null) || (pos.length && (opt.demo || opt.spec != null))) {
    invalid("scenario", msg("Choose one input for review. Use A [B], --demo or --spec file."));
  }
  const scenario = {},
    overrides = {},
    events = {},
    overrideWarnings = [];
  let defaults = {},
    buildId = null;
  const variant = (g, id, base = {}) => {
    const common = [...(base.set || []), ...(opt.set || [])];
    const edits = id === "b" ? opt["set-b"] || [] : [];
    const apply = (graph, list, field) => {
      for (const s of list) {
        const key = s.split("=")[0].trim();
        if (key.startsWith("cfg.") && key !== "cfg.thr")
          invalid(field, msg("The only supported cfg override is cfg.thr."), "unknown_parameter");
      }
      return withSets(graph, list, field, overrideWarnings);
    };
    let result = apply(g, common, "--set");
    if (edits.length) result = apply(result, edits, "--set-b");
    const extra = [...(base.events || []), ...parseEvents(opt.event)];
    result.events.push(...extra);
    if (extra.length && result.basis === "validated") result.lowered = true;
    overrides[id] = common.concat(edits);
    events[id] = extra;
    return result;
  };
  let a, b;
  if (opt.demo) {
    const dir = path.join(__dirname, "..", "cases", DEMO.slug);
    const c = loadCase(dir, { duration: dur, events: parseEvents });
    defaults = { ...DEMO, ...c.o, slo: c.c.reviewSlo };
    a = variant(c.g, "a", c.a);
    b = variant(c.g, "b", c.b);
    scenario.a = scenario.b = path.join(dir, c.c.scenario || "scenario.json");
  } else if (opt.spec != null) {
    const plan = readPlan(readJSON(opt.spec, { role: "review" }));
    defaults = plan.run;
    buildId = plan.buildId;
    scenario.a = scenario.b = path.resolve(opt.spec);
    a = variant(plan.a, "a");
    b = variant(plan.b, "b");
  } else {
    if (!pos.length || (!pos[1] && !opt["set-b"] && !opt["add-replica"]))
      invalid("scenario", msg("Give two scenarios or change B with --set-b or --add-replica. Try node cli.js review --demo."), "missing_argument");
    const read = (f, id) => {
      const { g, warn } = loadMeasured(f, { input: pos[1] ? { variant: id } : {}, validate: (doc) => validateScenario(doc, id) });
      if (warn.length) invalid(id, warn.join("\n"), "invalid_scenario");
      return g;
    };
    const first = read(pos[0], "a");
    a = variant(first, "a");
    b = variant(pos[1] ? read(pos[1], "b") : first, "b");
    if (opt["add-replica"]) b = addReplica(b);
    scenario.a = path.resolve(pos[0]);
    scenario.b = path.resolve(pos[1] || pos[0]);
  }
  const count = (k) => (opt[k] == null ? defaults[k] : /^\d+$/.test(opt[k]) ? Number(opt[k]) : NaN);
  const time = (k) => (opt[k] == null ? defaults[k] : dur(opt[k], "--" + k));
  const run = settings({
    loads: opt.loads ?? defaults.loads,
    stress: opt.stress ?? (opt.loads == null ? defaults.stress : []),
    slo: opt.slo ?? defaults.slo,
    seed: count("seed"),
    seeds: count("seeds"),
    duration: time("duration"),
    warmup: time("warmup"),
  });
  const derive = opt["add-replica"] ? { b: "add-replica" } : null;
  return { a, b, run, buildId, scenario, overrides, events, derive, overrideWarnings: [...new Set(overrideWarnings)] };
}

function link(plan, opt, edition) {
  const base = opt.base == null ? edition.offlineShareBase : share.checkBase(opt.base);
  if (!base)
    invalid(
      "--base",
      msg("Provide an absolute http(s) editor address with --base, without credentials, query or fragment."),
      "invalid_base"
    );
  try {
    return share.link(linkDocument(plan), base).href;
  } catch (e) {
    if (!(e instanceof share.ShareError)) throw e;
    invalid(
      "--link",
      msg("Both variants exceed the link limit for {0} ({1}). Export the plan as JSON.", e.reason, e.limit),
      "link_limit"
    );
  }
}

// Every tested point, with a witness for every condition on the candidate. The full sample matrix
// belongs in --report-file or --json. Leave out large node orders, event scripts and trace data.
function compact(r) {
  const changes = shortChanges(r).map((c) => (JSON.stringify(c).length > 160 ? { field: c.field, omitted: true } : c));
  const points = r.points.map((p) => ({
    load: p.load,
    required: p.required,
    transition: p.transition,
    ...(p.successDrop ? { successDrop: p.successDrop } : {}),
    ...(!p.trafficMatched ? { trafficReasons: p.trafficReasons } : {}),
    a: p.a.status,
    b: p.b.status,
    passed: [p.a.passed, p.b.passed],
    checks: p.b.checks.map((c, i) => ({ ...c, aMean: p.a.checks[i].mean, aWorst: p.a.checks[i].worst, transition: p.checks[i] })),
    ...(p.a.saturated || p.b.saturated ? { saturated: [p.a.saturated, p.b.saturated] } : {}),
    ...(p.bothSaturated ? { bothSaturated: true } : {}),
    ...(p.a.kvUnfit || p.b.kvUnfit ? { kvUnfit: [p.a.kvUnfit, p.b.kvUnfit] } : {}),
  }));
  return {
    verdict: r.verdict,
    trafficMatched: r.trafficMatched,
    conditions: r.conditions,
    points,
    changes,
    omittedChanges: r.changes.length - changes.length,
    ...(r.link ? { link: r.link } : {}),
  };
}

function agentResult(r, input) {
  const ok = r.verdict === "pass",
    result = compact(r),
    { point, check, index } = focus(r);
  const windows = {};
  for (const id of ["a", "b"]) {
    const { duration, warmup } = point[id];
    windows[id] = { duration, warmup };
  }
  const varying = r.points.some((p) =>
    ["a", "b"].some((id) => p[id].duration !== windows[id].duration || p[id].warmup !== windows[id].warmup)
  );
  const schedule = { loads: r.run.loads, stress: r.run.stress };
  if (varying) schedule.windows = r.points.map((p) => ({ load: p.load, a: p.a.duration, b: p.b.duration }));
  return {
    status: ok ? "ok" : "failed",
    basis: r.basis,
    warnings: r.warnings,
    result,
    detail: r,
    ...(!ok
      ? {
          error: {
            code: r.verdict === "missing" ? "missing_metric" : "slo_violated",
            field: "--slo",
            message: headline(r),
            ...(r.verdict === "fail" ? { hint: msg("Use error.replay to isolate the miss. Change B, then rerun the full review with the original targets.") } : {}),
            load: point.load,
            seed: check.seed,
            condition: index,
            replay: { loads: [point.load], stress: [], seed: check.seed, seeds: 1 },
          },
        }
      : {}),
    recipe: {
      seed: r.run.seed,
      seeds: r.run.seeds,
      windows,
      scenarios: input.scenario,
      overrides: input.overrides,
      derive: input.derive,
      events: input.events,
      conditions: r.conditions,
      metrics: r.conditions.map((c) => c.metric),
      schedule,
      budget: r.budget,
    },
  };
}

function execute(pos, opt, agent, tools) {
  if (opt["export-plan"] && (opt.link || agent || opt.json))
    invalid("--export-plan", msg("Use --export-plan on its own to write a reusable plan without simulating."), "format_conflict");
  if (opt.base != null && !opt.link) invalid("--base", msg("Only --link uses --base."), "flag_not_applicable");
  const input = readPair(pos, opt, tools),
    { a, b, run } = input;
  const { edition } = tools;
  let href;
  if (opt.link || opt["export-plan"]) {
    const doc = makePlan(a, b, run, edition.buildId);
    if (opt["export-plan"]) return { exit: 0, out: JSON.stringify(doc, null, 1) };
    href = link(doc, opt, edition);
    if (require('../i18n.js').lang === 'ru') {
      const url = new URL(href);
      url.searchParams.set('lang', 'ru');
      href = url.href;
    }
  }
  const human = !agent && !opt.json;
  const tty = require("./review-terminal.js");
  const progress = human && process.stderr.isTTY && process.env.TERM !== "dumb" ? tty.progress() : null;
  let result;
  try {
    result = review(a, b, run, progress?.update);
  } finally {
    progress?.clear();
  }
  result.buildId = edition.buildId;
  result.warnings = warnings(result);
  for (const w of input.overrideWarnings || []) {
    if (!result.warnings.includes(w)) result.warnings.push(w);
  }
  if (input.buildId && input.buildId !== edition.buildId)
    result.warnings.push(msg("The plan was created on a different build. These numbers come from this build."));
  if (href) result.link = href;
  const exit = { pass: 0, fail: 1, missing: 3 }[result.verdict];
  const out = agent ? agentResult(result, input)
    : opt.json ? JSON.stringify(result, null, 1)
    : process.stdout.isTTY && !opt.out ? tty.terminal(result)
    : markdown(result);
  return { exit, out };
}

function command(pos, opt, agent, tools) {
  // agentMain owns its journal. Protect every read (including traffic files) in ordinary -o mode too.
  const record = !agent && opt.out;
  if (record) track((opt.protectedReportInputs = []));
  try {
    return execute(pos, opt, agent, tools);
  } catch (e) {
    if (!(e instanceof ReviewError)) throw e;
    die(t(e.message, e.ru), { code: e.code, field: e.field });
  } finally {
    if (record) track(null);
  }
}

module.exports = { command };
