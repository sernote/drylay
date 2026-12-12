'use strict';
// --format agent-v1: one versioned JSON document on standard output, the same shape for every command that gives it.
//   requested(argv) → true when argv holds the explicit pair --format agent-v1; only then does the CLI answer this way,
//                     errors included
//   formatOutcome(operation, outcome, recipe) → {v: 1, operation, status, basis, result, warnings, recipe[, error]}
//       outcome = {status: 'ok' | 'failed', basis, result, warnings, error?}. 'failed' is a result of the command that
//       does not hold (a case claim, its evidence, an SLO); error then names the first reason.
//   formatError(operation, info, message) → the same envelope with status 'error' and no result or recipe
//       info = {code, field?, ...} from the failed input; an unnamed one is invalid_input.
// error = {code, field, message, hint}: code and field are the same in every language, message and hint are words.
const { msg } = require('./message.js');
const { LIMITS } = require('../experiments/capacity.js');

const FORMAT = 'agent-v1';
const requested = (argv) => argv.some((a, i) => a === '--format' && argv[i + 1] === FORMAT);

const SCHEMA = msg("Run node cli.js schema --json: each command lists its formats, and its topic lists its flags.");
const OVERRIDE = msg("Use \"node.parameter=value\", \"traffic=1.5\", \"pool:@llm=6\" or \"cfg.thr=80\". Select a node by name, ID, wildcard or type, e.g. @llm.");
const HINT = {
  invalid_loads: msg("Use increasing, disjoint lists, e.g. --loads 1 --stress 1.5,2."),
  missing_metric: msg("Inspect arrivals and completions in --report-file. Check the window and whether the metric exists for this graph."),
  review_limit: msg("Reduce seeds, the number of loads or the window. See node cli.js schema --json --topic command.review."),
  trace_unavailable: msg("Run review on the original scenario files or explicitly embed the traffic before export."),
  invalid_review: msg("Use --demo or supply A, B and --slo. A saved plan must be drylay-review v1."),
  override_range: msg("Use a value in the stated range. Check node limits with node cli.js schema --json --topic node.<type>."),
  duplicate_node: msg("Correct the duplicate node IDs or change the pool selector before rerunning the review."),
  invalid_trace_speed: msg("Use a positive finite traceRate with embedded rows. Check traffic multipliers."),
  missing_command: msg("Name a command first, e.g. node cli.js run scenarios/gateway.json --format agent-v1."),
  unknown_command: SCHEMA, unknown_flag: SCHEMA, missing_value: SCHEMA, flag_not_applicable: SCHEMA, missing_argument: SCHEMA,
  unsupported_format: SCHEMA,
  format_conflict: msg("Use --format agent-v1 alone, or the legacy --json or --csv without it."),
  output_conflict: msg("The answer goes to standard output. Name a detailed report with --report-file instead of -o."),
  write_refused: msg("--format agent-v1 never changes files. Run the command without it to write on purpose."),
  file_unreadable: msg("Check the path. A relative path counts from the working directory."),
  invalid_json: msg("Fix the JSON, then run node cli.js check <scenario> --format agent-v1."),
  invalid_scenario: msg("Fix the JSON, then run node cli.js check <scenario> --format agent-v1."),
  trace_unreadable: msg("A trace path counts from the directory of the scenario file. Put the trace there or fix the trace path of the node."),
  trace_invalid: msg("Each trace row needs t (or ts), prompt_tokens and completion_tokens. See node cli.js schema."),
  unsupported_node_type: msg("Run the scenario with a build that includes this type, or remove the node."),
  node_not_found: OVERRIDE, ambiguous_node: OVERRIDE, pool_not_found: OVERRIDE, override_syntax: OVERRIDE, override_target: OVERRIDE,
  unknown_parameter: msg("Ask node cli.js schema --json --topic node.<type> for the parameters of the node type."),
  expected_number: OVERRIDE, expected_boolean: OVERRIDE, allowed_values: msg("Ask node cli.js schema --json --topic node.<type> for the allowed values."),
  traffic_factor: OVERRIDE, pool_size: OVERRIDE, pool_too_large: OVERRIDE,
  invalid_duration: msg("Give seconds, or a number with m, h or d, e.g. 600, 10m, 1h."),
  invalid_number: msg("Give a nonnegative whole number."),
  invalid_event: msg("Use \"second:action:node[:seconds]\", e.g. \"120:kill:LLM-2\"."),
  invalid_condition: msg("Use metric<=value or metric>=value, comma-separated, e.g. \"ttft95<=1.5,okShare>=99.5\"."),
  unknown_source: msg("Check the client name or node ID on the scenario, e.g. \"source:Client.ttft95<=1.5\"."),
  ambiguous_source: msg("Use the source node ID after source: when multiple sources share a name."),
  report_collision: msg("Name a new file for the report. It may not be an input of this call, nor a link to one."),
  report_unwritable: msg("Name a report file in a directory this process can write."),
  recipe_unportable: msg("Keep each file beside the file that names it, or in a folder below that one, and name it by a relative path."),
  invalid_language: msg("Put en or ru after --lang, before the command."),
  evidence_unconfirmed: msg("Add the calibration and observed files the claimed evidence needs, or lower the scenario basis to assumed."),
  claim_failed: msg("Compare each claim with its value. If the model changed on purpose, revise the claim."),
  golden_mismatch: msg("If the model changed on purpose, record a new baseline with case record, without --format agent-v1."),
  slo_violated: msg("Change the variant or the conditions, then compare again."),
  invalid_node_range: msg("Give two whole numbers from {0} to {1} as MIN:MAX with MIN no greater than MAX, e.g. --node-range 1:8.", LIMITS.minNodes, LIMITS.maxNodes),
  pool_size_limit: msg("A pool that capacity searches holds {0} to {1} nodes: in the scenario, in each pool: override and after all of them.", LIMITS.minNodes, LIMITS.maxNodes),
  too_many_seeds: msg("Give at most {0} seeds: a size passes only on every seed, and one request runs at most {0} size/seed pairs.", LIMITS.pairs),
  search_incomplete: msg("result.search lists what was checked and why the search stopped. Check a range with --node-range MIN:MAX, a shorter window or fewer seeds."),
  no_passing_size: msg("result.tested names a violated condition of each size. Check other sizes, or change the scenario or the conditions."),
  no_passing_multiplier: msg("result.tested names a violated condition of each multiplier. Change the scenario or the conditions."),
};
const DEFAULT_HINT = msg("Fix the input named in the message and repeat the call.");
const hintFor = (code) => (Object.prototype.hasOwnProperty.call(HINT, code) ? HINT[code] : DEFAULT_HINT);

function errorOf(info, message) {
  const { code, field, message: words, ...more } = info || {};
  const named = code || 'invalid_input';
  return { code: named, field: field != null ? field : null, message, hint: hintFor(named), ...more };
}

function formatOutcome(operation, outcome, recipe) {
  return { v: 1, operation, status: outcome.status, basis: outcome.basis, result: outcome.result, warnings: outcome.warnings || [], recipe,
    ...(outcome.error ? { error: errorOf(outcome.error, outcome.error.message) } : {}) };
}

function formatError(operation, info, message) {
  return { v: 1, operation, status: 'error', basis: null, result: null, warnings: [], recipe: null, error: errorOf(info, message) };
}

module.exports = { FORMAT, requested, formatOutcome, formatError };
