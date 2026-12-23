#!/usr/bin/env node
// Renames recordings from the repo's standard form
//   DSM-500-4_2026-12-22_Prabin-Kumar-Panigrahi.mp4
// to a name built from a professor -> label mapping you control:
//   EAIS_L4_2026-12-22.mp4
//
// The mapping lives in a JSON rules file (default ./rename-rules.json).
// Safe by default: only PRINTS the plan. Add --apply to rename. Every applied
// run writes rename-prof-log-<timestamp>.json so it can be reversed.
//
// Usage:
//   node rename-by-professor.mjs --init [--dir ./recordings] [--rules rename-rules.json]
//   node rename-by-professor.mjs [--dir ./recordings] [--rules rename-rules.json] [--apply]
//   node rename-by-professor.mjs --undo rename-prof-log-XXXX.json
//
//   --init    scan --dir and write a starter rules file listing every
//             (course, professor) pair found, with label "TODO" to fill in
//   --apply   actually rename (default is a dry run)
//   --undo    reverse a previous run from its log file
//
// Rules file:
// {
//   "template":  "{label}_L{n}_{date}.mp4",   // default for every rule
//   "numbering": "session",                   // "session" | "perProfessor"
//   "folder":    "",                          // optional, e.g. "{label}"; "" = stay in place
//   "rules": [
//     { "course": "DSM-500", "faculty": "Prabin-Kumar-Panigrahi", "label": "EAIS" },
//     { "course": "DSM-500", "faculty": "Rohit-Kapoor",           "label": "PM"   },
//     { "faculty": ["Pritee Sharma", "Bodhisatwa Mazumdar"],      "label": "OB", "numbering": "perProfessor" }
//   ]
// }
//
// Rule fields:
//   label      text used for {label} (required; "TODO" = not filled in yet, skipped)
//   course     optional, e.g. "DSM-500". Omit to match any course
//   faculty    a name or a list of names. A rule matches a file when ALL words
//              of one listed name appear in the file's professor name
//              (case-insensitive, titles and punctuation ignored)
//   template / numbering / folder   optional per-rule overrides
//
// Rules are checked top to bottom and the first match wins, so put specific
// rules before general ones.
//
// Numbering:
//   session       {n} comes from the session number(s) already in the file name
//                 (-4_ gives 04, -6-7_ gives 06-07)
//   perProfessor  {n} counts that rule's label+course in date order, using only
//                 the files in --dir. A file covering two lectures takes two
//                 numbers (06-07)
//   Lecture numbers are always at least two digits: 01 to 09, then 10, 11, ...
//
// Template placeholders:
//   {label} {n} {date} {course} {session} {faculty}
//   {n} is padded and joined for multi-lecture files (06-07); {nn} is the same
//   as {n}; {session} is the raw number(s) from the file name (6-7)
//
// Input files must already be in the standard form DSM-NNN-S_YYYY-MM-DD_Name.mp4
// (S can be several sessions, e.g. DSM-502-6-7_2026-12-19_Debasish-Maitra.mp4)
// (run rename-recordings.mjs first for anything else).

import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (f, d = null) => {
  const i = args.indexOf(f);
  return i !== -1 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : d;
};

const KNOWN = ["--dir", "--rules", "--apply", "--init", "--undo"];
const bad = args.find((a) => a.startsWith("--") && !KNOWN.includes(a));
if (bad) {
  console.error(`Unknown option ${bad}. See the header of this file for usage.`);
  process.exit(2);
}

// ---------- undo ----------
if (has("--undo")) {
  const logFile = val("--undo");
  if (!logFile || !fs.existsSync(logFile)) {
    console.error("--undo needs an existing rename-prof-log-*.json file");
    process.exit(1);
  }
  const log = JSON.parse(fs.readFileSync(logFile, "utf8"));
  let ok = 0;
  for (const { from, to } of [...log].reverse()) {
    if (!fs.existsSync(to)) { console.log(`SKIP  missing: ${to}`); continue; }
    if (fs.existsSync(from)) { console.log(`SKIP  would overwrite: ${from}`); continue; }
    fs.mkdirSync(path.dirname(from), { recursive: true });
    fs.renameSync(to, from);
    console.log(`UNDO  ${to} -> ${from}`);
    ok++;
  }
  console.log(`Restored ${ok} of ${log.length} file(s).`);
  process.exit(0);
}

// ---------- scan ----------
const root = path.resolve(val("--dir", "./recordings"));
const rulesPath = path.resolve(val("--rules", "./rename-rules.json"));
if (!fs.existsSync(root)) {
  console.error(`Folder not found: ${root}`);
  process.exit(1);
}

function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (/\.mp4$/i.test(e.name)) out.push(p);
  }
  return out;
}

const STD = /^(DSM-\d{3})-(\d+(?:[-&]\d+)*)_(\d{4}-\d{2}-\d{2})_(.+?)(?:_\d+)?\.mp4$/i;
const files = [];
const notStandard = [];
for (const file of walk(root).sort()) {
  const m = path.basename(file).match(STD);
  if (!m) { notStandard.push(file); continue; }
  files.push({ file, course: m[1].toUpperCase(), sessions: m[2].split(/[-&]/).map(Number), date: m[3], faculty: m[4] });
}

// ---------- init ----------
if (has("--init")) {
  if (fs.existsSync(rulesPath)) {
    console.error(`${rulesPath} already exists. Delete it or pass a different --rules path.`);
    process.exit(1);
  }
  const seen = new Map();
  for (const f of files) seen.set(`${f.course}|${f.faculty}`, { course: f.course, faculty: f.faculty, label: "TODO" });
  const rules = [...seen.values()].sort((a, b) => a.course.localeCompare(b.course) || a.faculty.localeCompare(b.faculty));
  const starter = { template: "{label}_L{n}_{date}.mp4", numbering: "session", folder: "", rules };
  fs.writeFileSync(rulesPath, JSON.stringify(starter, null, 2) + "\n");
  console.log(`Wrote ${rulesPath} with ${rules.length} (course, professor) pair(s). Replace each "TODO" label, then run without --init.`);
  process.exit(0);
}

// ---------- rules ----------
if (!fs.existsSync(rulesPath)) {
  console.error(`Rules file not found: ${rulesPath}\nCreate a starter with: node rename-by-professor.mjs --init --dir ${val("--dir", "./recordings")}`);
  process.exit(1);
}
let cfg;
try {
  cfg = JSON.parse(fs.readFileSync(rulesPath, "utf8"));
} catch (e) {
  console.error(`Could not parse ${rulesPath}: ${e.message}`);
  process.exit(1);
}
const DEFAULT_TEMPLATE = cfg.template ?? "{label}_L{n}_{date}.mp4";
const DEFAULT_NUMBERING = cfg.numbering ?? "session";
const DEFAULT_FOLDER = cfg.folder ?? "";
const TITLES = new Set(["prof", "dr", "mr", "ms", "mrs"]);
const words = (s) =>
  String(s).toLowerCase().split(/[^a-z]+/).filter((w) => w && !TITLES.has(w));

const rules = (cfg.rules ?? []).map((r, i) => {
  if (!r.label) throw new Error(`rules[${i}] has no "label"`);
  const names = (Array.isArray(r.faculty) ? r.faculty : [r.faculty]).filter(Boolean).map(words).filter((w) => w.length);
  if (!names.length) throw new Error(`rules[${i}] needs a "faculty" name`);
  const numbering = r.numbering ?? DEFAULT_NUMBERING;
  if (!["session", "perProfessor"].includes(numbering)) throw new Error(`rules[${i}]: numbering must be "session" or "perProfessor"`);
  return { ...r, names, course: r.course ? String(r.course).toUpperCase().replace(/^DSM[-_ ]*/, "DSM-") : null, numbering };
});

function matches(rule, f) {
  if (rule.course && rule.course !== f.course) return false;
  const have = new Set(words(f.faculty));
  return rule.names.some((n) => n.every((w) => have.has(w)));
}

// ---------- match files to rules ----------
const matched = [];
const skipped = [];
for (const f of files) {
  const hits = rules.filter((r) => matches(r, f));
  if (!hits.length) { skipped.push({ file: f.file, reason: `no rule for ${f.course} / ${f.faculty}` }); continue; }
  const rule = hits[0];
  if (new Set(hits.map((h) => h.label)).size > 1) {
    console.log(`WARN  ${path.basename(f.file)} matches several rules (${hits.map((h) => h.label).join(", ")}); using first: ${rule.label}`);
  }
  if (String(rule.label).toUpperCase() === "TODO") { skipped.push({ file: f.file, reason: `label for ${f.faculty} is still TODO` }); continue; }
  matched.push({ ...f, rule });
}

// ---------- numbering ----------
const groups = new Map();
for (const it of matched) {
  if (it.rule.numbering !== "perProfessor") { it.nums = it.sessions; continue; }
  const k = `${it.course}|${it.rule.label}`;
  groups.set(k, [...(groups.get(k) ?? []), it]);
}
for (const list of groups.values()) {
  list.sort((a, b) => a.date.localeCompare(b.date) || a.file.localeCompare(b.file));
  let next = 1;
  for (const it of list) {
    it.nums = it.sessions.map(() => next++);
  }
}

// ---------- plan ----------
const safe = (s) => String(s).replace(/[\\/:*?"<>|]/g, "-");
function fill(tpl, vars, where) {
  return tpl.replace(/\{(\w+)\}/g, (_, k) => {
    if (!(k in vars)) throw new Error(`Unknown placeholder {${k}} in ${where}`);
    return safe(vars[k]);
  });
}

const claimed = new Set();
const plan = [];
matched.sort((a, b) => a.course.localeCompare(b.course) || a.date.localeCompare(b.date) || a.file.localeCompare(b.file));
for (const it of matched) {
  const padded = it.nums.map((x) => String(x).padStart(2, "0")).join("-");
  const vars = {
    label: it.rule.label, n: padded, nn: padded,
    date: it.date, course: it.course, session: it.sessions.join("-"), faculty: it.faculty,
  };
  let name = fill(it.rule.template ?? DEFAULT_TEMPLATE, vars, "template");
  if (!/\.mp4$/i.test(name)) name += ".mp4";
  const folderTpl = it.rule.folder ?? DEFAULT_FOLDER;
  const dir = folderTpl ? path.join(root, fill(folderTpl, vars, "folder")) : path.dirname(it.file);
  let target = path.join(dir, name);
  const stem = name.replace(/\.mp4$/i, "");
  let k = 2;
  while (target !== it.file && (claimed.has(target) || fs.existsSync(target))) {
    target = path.join(dir, `${stem}_${k++}.mp4`);
  }
  claimed.add(target);
  plan.push({ from: it.file, to: target });
}

// ---------- report / apply ----------
const rel = (p) => path.relative(root, p) || p;
let changes = 0;
for (const { from, to } of plan) {
  if (from === to) { console.log(`OK    ${rel(from)}`); continue; }
  console.log(`${has("--apply") ? "RENAME" : "WOULD "} ${rel(from)}\n        -> ${rel(to)}`);
  changes++;
}
for (const s of skipped) console.log(`SKIP  ${rel(s.file)}  (${s.reason})`);
if (notStandard.length) {
  console.log(`NOTE  ${notStandard.length} file(s) are not in DSM-NNN-S_date_Name form and were ignored (already renamed, or run rename-recordings.mjs first).`);
}

if (!has("--apply")) {
  console.log(`\nDry run: ${changes} rename(s), ${skipped.length} skipped. Add --apply to do it.`);
  process.exit(0);
}

const log = [];
for (const { from, to } of plan) {
  if (from === to) continue;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.renameSync(from, to);
  log.push({ from, to });
}
if (log.length) {
  const logFile = `rename-prof-log-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  fs.writeFileSync(logFile, JSON.stringify(log, null, 2));
  console.log(`\nRenamed ${log.length} file(s). Undo with: node rename-by-professor.mjs --undo ${logFile}`);
} else {
  console.log("\nNothing to rename.");
}
