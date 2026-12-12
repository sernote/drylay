"use strict";
// A short summary for a terminal. Pipes and -o retain the full Markdown note.
const { msg } = require("./message.js");
const { BASIS } = require("../types.js");
const {
  decimal,
  value,
  label,
  target,
  verdictLabel,
  transitionLabel,
  focus,
  headline,
  changeText,
  seedText,
  windowText,
  replayFlags,
} = require("../review/report.js");

const plain = (s) => String(s).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, " ");
const colors = () => !process.env.NO_COLOR && process.env.TERM !== "dumb" && !!process.stdout.hasColors?.();

function progress() {
  let previous = 0,
    next = 0;
  const width = Math.max(0, (process.stderr.columns || 80) - 1);
  const write = (s) => {
    process.stderr.write("\r" + s.padEnd(previous));
    previous = s.length;
  };
  return {
    update(p) {
      const now = Date.now();
      if (!p.side || (now < next && p.done !== p.total)) return;
      next = now + 100;
      write(
        (p.done + "/" + p.total + "  ·  " + decimal(p.load) + "× " + p.side.toUpperCase() + "  ·  seed " + p.seed).slice(0, width)
      );
    },
    clear() {
      if (previous) process.stderr.write("\r" + " ".repeat(previous) + "\r");
    },
  };
}

function terminal(r) {
  const width = Math.max(16, process.stdout.columns || 80),
    color = colors();
  const lines = [];
  const paint = (s, style) => (color && style ? "\x1b[" + style + "m" + s + "\x1b[0m" : s);
  function print(text, style) {
    let rest = plain(text);
    while (rest.length > width) {
      const cut = rest.lastIndexOf(" ", width);
      const at = cut > 0 ? cut : width - (/[\ud800-\udbff]/.test(rest[width - 1]) ? 1 : 0);
      lines.push(paint(rest.slice(0, at), style));
      rest = rest.slice(at).trimStart();
    }
    lines.push(paint(rest, style));
  }
  const { point, index, condition, check } = focus(r);
  const symbol = { pass: "✓", fail: "×", missing: "?" };
  const tone = { pass: "1;32", fail: "1;31", missing: "1;33" };
  print(symbol[r.verdict] + " " + verdictLabel(r.verdict), tone[r.verdict]);
  print(headline(r));
  for (const warning of r.warnings) print("! " + warning, "33");
  if (r.changes.length) {
    const first = changeText(r.changes[0]);
    const count = r.changes.length > 1 ? "  (+" + (r.changes.length - 1) + ")" : "";
    const max = width - count.length;
    print((first.length > max ? first.slice(0, max - 1) + "…" : first) + count);
  }
  print("");
  print(msg("● Required · A/B count runs meeting every target"), "1");
  print(r.conditions.map(target).join(" · "));
  const rows = r.points.map((p) => {
    const c = p.b.checks[index];
    const passed = (side) => side.passed + "/" + r.run.seeds;
    return [
      (p.required ? "● " : "  ") + decimal(p.load) + "×",
      passed(p.a),
      symbol[p.b.status] + " " + passed(p.b),
      value(condition.metric, c.worst, { atLeast: c.atLeast }),
      String(c.seed),
      value(condition.metric, c.margin, { delta: true }),
      transitionLabel(p.transition),
    ];
  });
  const header = [msg("Load"), "A", "B", msg("Worst B") + " · " + label(condition.metric), "seed", msg("Margin"), msg("Result")];
  const sizes = header.map((s, i) => Math.max(s.length, ...rows.map((row) => row[i].length)));
  let n = sizes.length;
  while (n > 3 && sizes.slice(0, n).reduce((a, b) => a + b + 2, -2) > width) n--;
  const rowText = (row) =>
    row
      .slice(0, n)
      .map((s, i) => (i && i !== 6 ? s.padStart(sizes[i]) : s.padEnd(sizes[i])))
      .join("  ")
      .trimEnd();
  print(rowText(header), "1");
  for (const row of rows) print(rowText(row));
  print("");
  print(msg("Means at {0}× · A → B", decimal(point.load)), "1");
  const pair = (k) => label(k) + "  " + value(k, point.a.mean[k]) + " → " + value(k, point.b.mean[k]);
  for (const [x, y] of [
    ["ttft95", "e2e95"],
    ["okShare", "perHour"],
  ]) {
    const a = pair(x),
      b = pair(y);
    if (a.padEnd(34).length + 2 + b.length <= width) print(a.padEnd(34) + "  " + b);
    else {
      print(a);
      print(b);
    }
  }
  print([seedText(r.run), windowText(point), msg("{0} simulations", r.budget.runs)].join(" · "));
  print("A " + BASIS[r.basis.a] + " / B " + BASIS[r.basis.b] + " · " + msg("Verify against measurements."));
  if (r.verdict !== "pass") {
    print("");
    print(msg("Replay with these load and seed options"), "1");
    print(replayFlags(point, check));
  }
  if (r.link) lines.push("", plain(r.link));
  return lines.join("\n");
}

module.exports = { progress, terminal };
