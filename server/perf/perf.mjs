// Compares the JS server (bin/server.js) and the Rust server (release build):
// CPU time and memory of the server process, and the size of its files.
//
// Run from the repo root:  node server/perf/perf.mjs [runs]
// Or against the server image instead of a release build:  IMAGE=<image> node server/perf/perf.mjs [runs]
// With more than one run it shows the average of each number ± its standard deviation.
// The workload can be changed with environment variables (defaults in brackets):
//   PERF_RUNS     runs, when not given as the argument [3]
//   PERF_USERS    people connected at once [200]
//   PERF_PEOPLE   people in each document [4]; there are PERF_USERS / PERF_PEOPLE documents
//   PERF_EDITS    keystrokes per person [200]
//   PERF_DOC_MB   size of the big document, in MB of text; decimals are fine [~1]
// e.g. 5 runs with 500 people:  PERF_RUNS=5 PERF_USERS=500 node server/perf/perf.mjs
// Linux only: it reads the server's CPU and memory from /proc/<pid>.
// Besides printing the tables, it saves them to perf-report.md and every run's numbers to
// perf-results.json, in the folder it's run from.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, readdirSync, realpathSync, statSync, copyFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as Y from "yjs";

const SERVER_DIR = fileURLToPath(new URL("..", import.meta.url));
const REPO_DIR = join(SERVER_DIR, "..");
const IMAGE = process.env.IMAGE;
process.env.RUST_SERVER = IMAGE ? join(SERVER_DIR, "compat-tests/run-image.sh") : join(SERVER_DIR, "target/release/server");
const helpers = await import("../compat-tests/helpers.mjs");
const { eventually, newDatabase, openDocument, removeDatabase, sleep } = helpers;
const startServer = async (...args) => measurable(await helpers.startServer(...args));
const restart = async (server) => measurable(await helpers.restart(server));

// the workload
const numberFromEnv = (name, fallback) => {
  const value = Number(process.env[name] ?? fallback);
  assert(Number.isInteger(value) && value > 0, `${name} must be a whole number above 0`);
  return value;
};
const PEOPLE = numberFromEnv("PERF_PEOPLE", 4); // people in each document
const ROOMS = Math.ceil(numberFromEnv("PERF_USERS", 200) / PEOPLE); // documents open at the same time
const EDITS = numberFromEnv("PERF_EDITS", 200); // keystrokes per person
const BIG_DOC_CHUNK = "lorem ipsum ".repeat(40); // the big document is saved as updates of 480 characters each...
const BIG_DOC_UPDATES = process.env.PERF_DOC_MB ? bigDocUpdates(Number(process.env.PERF_DOC_MB)) : 2000; // ...this many (~1 MB)

function bigDocUpdates(mb) {
  assert(mb > 0, "PERF_DOC_MB must be a number above 0");
  return Math.max(1, Math.round((mb * 1e6) / BIG_DOC_CHUNK.length));
}

if (!IMAGE) {
  console.log("Building the Rust server (release)...");
  const build = spawnSync("cargo", ["build", "--release"], { cwd: SERVER_DIR, stdio: "inherit" });
  if (build.status !== 0) process.exit(1);
}

const RUNS = process.argv[2] ? Number(process.argv[2]) : numberFromEnv("PERF_RUNS", 3);
const results = { js: [], rust: [] }; // one entry per run
for (let run = 1; run <= RUNS; run++) {
  // alternate which server goes first, so neither always gets the warmer machine
  const order = run % 2 === 1 ? ["js", "rust"] : ["rust", "js"];
  for (const kind of order) {
    console.log(`\n== run ${run} of ${RUNS}: ${kind} server`);
    results[kind].push({
      idle: await idle(kind),
      busy: await busy(kind),
      bigDoc: await bigDocument(kind),
    });
  }
}
const sizes = fileSizes();
const report = reportOf(results, sizes);
console.log(report);
writeFileSync("perf-report.md", report + "\n");
writeFileSync(
  "perf-results.json",
  JSON.stringify({ date: new Date().toISOString(), workload: { ROOMS, PEOPLE, EDITS, BIG_DOC_UPDATES }, runs: results, sizes }, null, 2) + "\n",
);
console.log("\nSaved perf-report.md and perf-results.json");
process.exit(0);

// --- the scenarios

// a server nobody uses
async function idle(kind) {
  const server = await startServer(kind);
  await sleep(1000);
  const memory = memoryOf(server.pid);
  await server.stop();
  removeDatabase(server.db);
  return { rssMb: memory.rssMb };
}

// ROOMS documents with PEOPLE people each, everyone typing EDITS characters at once
async function busy(kind) {
  const server = await startServer(kind);
  const cpuStart = cpuSecondsOf(server.pid);

  console.log(`  opening ${ROOMS * PEOPLE} connections...`);
  let started = Date.now();
  const rooms = [];
  for (let room = 0; room < ROOMS; room++) {
    const people = [];
    for (let person = 0; person < PEOPLE; person++) {
      const document = await openDocument(server, `perf-room-${room}`);
      document.awareness.setLocalStateField("user", { name: `user-${room}-${person}`, color: "#30bced" }); // like collaboration.js
      people.push(document);
    }
    rooms.push(people);
  }
  const connectSeconds = (Date.now() - started) / 1000;
  const connectedMemory = memoryOf(server.pid);

  console.log(`  everyone types ${EDITS} characters...`);
  const cpuBeforeTyping = cpuSecondsOf(server.pid);
  started = Date.now();
  await Promise.all(rooms.flat().map((person) => type(person, EDITS)));
  // done when every person sees everyone's text
  const expected = PEOPLE * EDITS;
  await eventually(() => {
    if (!rooms.flat().every((person) => person.text.length === expected)) throw new Error("not synced yet");
  }, 600_000); // more people take longer
  const typingSeconds = (Date.now() - started) / 1000;
  const memory = memoryOf(server.pid);
  await savingDone(server.db); // the Rust server writes its logs in the background: count that work too
  const typingCpu = cpuSecondsOf(server.pid) - cpuBeforeTyping;

  rooms.flat().forEach((person) => person.close());
  await savingDone(server.db);
  const totalCpu = cpuSecondsOf(server.pid) - cpuStart;
  await server.stop();
  const disk = databaseSize(server.db);
  removeDatabase(server.db);

  return {
    connectSeconds,
    connectedRssMb: connectedMemory.rssMb,
    typingSeconds,
    typingCpu,
    totalCpu,
    rssMb: memory.rssMb,
    peakRssMb: memory.peakRssMb,
    ...disk,
  };
}

// a big document saved as BIG_DOC_UPDATES updates: how long does a fresh server take to open it?
async function bigDocument(kind) {
  let server = await startServer(kind, newDatabase());
  console.log(`  writing a big document (${BIG_DOC_UPDATES} updates)...`);
  const writer = await openDocument(server, "big-doc");
  for (let i = 0; i < BIG_DOC_UPDATES; i++) {
    writer.text.insert(writer.text.length, BIG_DOC_CHUNK);
    if (i % 50 === 0) await sleep(1); // let the updates go out
  }
  writer.close();
  await savingDone(server.db);

  server = await restart(server); // a fresh process: the document is only on disk now
  await sleep(500);
  const before = memoryOf(server.pid);
  const cpuBefore = cpuSecondsOf(server.pid);

  console.log("  opening it on a fresh server...");
  const started = Date.now();
  const reader = await openDocument(server, "big-doc");
  const openSeconds = (Date.now() - started) / 1000;
  const loadCpu = cpuSecondsOf(server.pid) - cpuBefore;
  const after = memoryOf(server.pid);
  const length = reader.text.length;
  reader.close();
  assert.equal(length, BIG_DOC_UPDATES * BIG_DOC_CHUNK.length, `the ${kind} server didn't open the whole big document`);

  await server.stop();
  removeDatabase(server.db);
  return { openSeconds, loadCpu, rssBeforeMb: before.rssMb, rssAfterMb: after.rssMb, length };
}

// one character at a time at the end, like typing; gives other connections a turn every 10.
// like the editor, every keystroke also updates who is here: lastChanged (hideUsernames.js)
// and the cursor (y-codemirror), each its own awareness message
async function type(person, count) {
  for (let i = 0; i < count; i++) {
    person.text.insert(person.text.length, "x");
    person.awareness.setLocalStateField("lastChanged", Date.now());
    const cursor = Y.createRelativePositionFromTypeIndex(person.text, person.text.length);
    person.awareness.setLocalStateField("cursor", { anchor: cursor, head: cursor });
    if (i % 10 === 0) await sleep(1);
  }
}

// --- measuring

// from the image, the process the tests start is `podman run`, not the server: point `pid` at the server
function measurable(server) {
  if (server.kind !== "rust" || !IMAGE) return server;
  const container = `myst-server-${new URL(server.http).port}`; // see run-image.sh
  const init = execFileSync("podman", ["inspect", "-f", "{{.State.Pid}}", container]).toString().trim();
  const [child] = readFileSync(`/proc/${init}/task/${init}/children`, "utf8").trim().split(" ");
  return { ...server, pid: Number(child) }; // --init runs the server as podman-init's child
}

// waits until the database folder, logs included, stops growing:
// the JS server saves documents in the background, the Rust server writes logs in the background
async function savingDone(db) {
  let last = -1;
  for (;;) {
    const size = folderSize(db);
    if (size === last) return;
    last = size;
    await sleep(1000);
  }
}

// CPU time the process used so far (user + system), in seconds
function cpuSecondsOf(pid) {
  const fields = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ");
  const ticksPerSecond = 100; // `getconf CLK_TCK`
  return (Number(fields[11]) + Number(fields[12])) / ticksPerSecond;
}

// memory in use now (RSS) and the most it ever used (peak), in MB
function memoryOf(pid) {
  const status = readFileSync(`/proc/${pid}/status`, "utf8");
  const kb = (name) => Number(status.match(new RegExp(`${name}:\\s+(\\d+)`))[1]);
  return { rssMb: kb("VmRSS") / 1024, peakRssMb: kb("VmHWM") / 1024 };
}

// the LevelDB files, and the logs (in logs/ inside the database folder, see startServer)
function databaseSize(db) {
  const logs = join(db, "logs");
  return { databaseMb: folderSize(db, [logs]) / 1e6, logsMb: folderSize(logs) / 1e6 };
}

function folderSize(path, skip = []) {
  let total = 0;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const full = join(path, entry.name);
    if (skip.includes(full)) continue;
    total += entry.isDirectory() ? folderSize(full, skip) : statSync(full).size;
  }
  return total;
}

// what has to be on the server machine to run each one
function fileSizes() {
  if (IMAGE) return { ...jsSizes(), rustImageMb: Number(execFileSync("podman", ["image", "inspect", "-f", "{{.Size}}", IMAGE])) / 1e6 };
  const rustBinary = join(SERVER_DIR, "target/release/server");
  const stripped = join(mkdtempSync(join(tmpdir(), "myst-perf-")), "server");
  copyFileSync(rustBinary, stripped);
  execFileSync("strip", [stripped]);
  return { ...jsSizes(), rustMb: statSync(rustBinary).size / 1e6, rustStrippedMb: statSync(stripped).size / 1e6 };
}

function jsSizes() {
  const nodeBinary = realpathSync(process.execPath);
  const jsDir = join(REPO_DIR, "bin");
  return {
    jsCodeMb: folderSize(jsDir, [join(jsDir, "node_modules")]) / 1e6,
    jsModulesMb: folderSize(join(jsDir, "node_modules")) / 1e6,
    nodeMb: statSync(nodeBinary).size / 1e6,
  };
}

// --- the report

// the tables, in markdown
function reportOf(r, sizes) {
  // one row: the average of every run, ± the standard deviation when there was more than one run
  const row = (label, value, digits, unit) => {
    const js = r.js.map(value);
    const rust = r.rust.map(value);
    const cell = (values) => {
      const text = average(values).toFixed(digits);
      return values.length > 1 ? `${text} ± ${standardDeviation(values).toFixed(digits)}${unit}` : `${text}${unit}`;
    };
    const ratio = average(js) / average(rust);
    // too little to divide by (e.g. 0.00 s of CPU on a small workload): no ratio, only the verdict
    const ratioText = Number.isFinite(ratio) ? `${ratio.toFixed(1)}×` : "—";
    return `| ${label} | ${cell(js)} | ${cell(rust)} | ${ratioText} | ${verdict(Number.isNaN(ratio) ? 1 : ratio)} |`;
  };
  const length = (r.rust[0].bigDoc.length / 1e6).toFixed(1);
  const lines = [
    `## Results: ${RUNS === 1 ? "1 run" : `average of ${RUNS} runs ± standard deviation`}`,
    "",
    `${ROOMS} documents × ${PEOPLE} people, ${EDITS} keystrokes each; logging on; Rust ${IMAGE ? `from the image \`${IMAGE}\`` : "release build"}.`,
    "Less is better everywhere,",
    "so a JS / Rust above 1× means Rust is better.",
    "",
    "Memory is the RAM the server process holds (RSS).",
    "CPU is how long the server kept a processor core busy: the work it did, not how long it took.",
    "Waiting doesn't count, and time on several cores adds up.",
    "Times are measured by the test client, which runs in one Node process with all the people,",
    "so they include the client's own work.",
    "",
    "| | JS | Rust | JS / Rust | Rust is |",
    "|---|---|---|---|---|",
    row("Memory, idle", (run) => run.idle.rssMb, 1, " MB"),
    row(`Memory, ${ROOMS * PEOPLE} connections open`, (run) => run.busy.connectedRssMb, 1, " MB"),
    row("Memory, after everyone typed", (run) => run.busy.rssMb, 1, " MB"),
    row("Memory, peak", (run) => run.busy.peakRssMb, 1, " MB"),
    row(`Time to open ${ROOMS * PEOPLE} connections`, (run) => run.busy.connectSeconds, 2, " s"),
    row(`Time until all ${ROOMS * PEOPLE * EDITS} keystrokes synced`, (run) => run.busy.typingSeconds, 2, " s"),
    row("CPU used by the server for the typing", (run) => run.busy.typingCpu, 2, " s"),
    row("CPU used by the server, whole busy run (connect, type, save)", (run) => run.busy.totalCpu, 2, " s"),
    row("Database size after the busy run", (run) => run.busy.databaseMb, 2, " MB"),
    row("Log files after the busy run", (run) => run.busy.logsMb, 2, " MB"),
    row(`Open a ~${length} MB document (${BIG_DOC_UPDATES} updates) on a fresh server`, (run) => run.bigDoc.openSeconds, 2, " s"),
    row("CPU used by the server to open it", (run) => run.bigDoc.loadCpu, 2, " s"),
    row("Memory after opening it", (run) => run.bigDoc.rssAfterMb, 1, " MB"),
    "",
    "## What has to be on the server",
    "",
    "| | Size |",
    "|---|---|",
    IMAGE
      ? `| Rust: the image \`${IMAGE}\` (Debian + server) | ${sizes.rustImageMb.toFixed(1)} MB |`
      : `| Rust: \`target/release/server\` | ${sizes.rustMb.toFixed(1)} MB (${sizes.rustStrippedMb.toFixed(1)} MB stripped) |`,
    `| JS: \`bin/\` code | ${sizes.jsCodeMb.toFixed(2)} MB |`,
    `| JS: \`bin/node_modules\` | ${sizes.jsModulesMb.toFixed(1)} MB |`,
    `| JS: the \`node\` binary | ${sizes.nodeMb.toFixed(1)} MB |`,
    `| **JS total** | **${(sizes.jsCodeMb + sizes.jsModulesMb + sizes.nodeMb).toFixed(1)} MB** |`,
  ];
  return lines.join("\n");
}

function average(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

// how far the runs typically are from the average (sample standard deviation)
function standardDeviation(values) {
  const mean = average(values);
  const squares = values.reduce((sum, value) => sum + (value - mean) ** 2, 0);
  return Math.sqrt(squares / (values.length - 1));
}

// within 10% counts as the same
function verdict(ratio) {
  if (ratio > 1.1) return "✅ better";
  if (ratio < 0.9) return "❌ worse";
  return "➖ same";
}
