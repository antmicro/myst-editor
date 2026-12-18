import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebsocketProvider } from "y-websocket";
import * as Y from "yjs";

const WebSocket = createRequire(import.meta.url)("ws");
process.setMaxListeners(1000); // y-websocket adds an exit listener for every open document

const SERVER_DIR = fileURLToPath(new URL("..", import.meta.url));
const JS_SERVER_DIR = join(SERVER_DIR, "../bin");
// the perf script uses the release build, CI the server image (see run-image.sh)
const RUST_SERVER = process.env.RUST_SERVER ?? join(SERVER_DIR, "target/debug/server");

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// builds the debug server, unless RUST_SERVER says which server to use
export function buildRustServer() {
  if (process.env.RUST_SERVER) return;
  const build = spawnSync("cargo", ["build"], { cwd: SERVER_DIR, stdio: "inherit" });
  assert.equal(build.status, 0, "cargo build failed");
}

// a fresh, empty database folder
export function newDatabase() {
  return mkdtempSync(join(tmpdir(), "myst-compat-db-"));
}

// starts the "js" or "rust" server on a free port, storing documents in `db`.
export async function startServer(kind, db = newDatabase()) {
  const port = await freePort();
  const env = { ...process.env, PORT: String(port), HOST: "localhost", YPERSISTENCE: db, LOGDIR: join(db, "logs") };
  delete env.CALLBACK_URL;
  const process_ =
    kind === "js" ? spawn("node", ["server.js"], { cwd: JS_SERVER_DIR, env, stdio: "ignore" }) : spawn(RUST_SERVER, [], { env, stdio: "ignore" });

  const server = {
    kind,
    pid: process_.pid, // for reading its CPU and memory use from /proc
    db,
    ws: `ws://localhost:${port}`,
    http: `http://localhost:${port}`,
    async stop() {
      await sleep(300); // let it finish writing to the database
      process_.kill();
      if (process_.exitCode === null && process_.signalCode === null) await once(process_, "exit");
    },
  };
  await waitUntilUp(server.http, process_);
  return server;
}

// stops the server, then starts the same kind on the same database.
export async function restart(server) {
  await server.stop();
  return startServer(server.kind, server.db);
}

// opens a document like the editor: a Yjs document synced through y-websocket.
export async function openDocument(server, room, { user } = {}) {
  const doc = new Y.Doc();
  const provider = new WebsocketProvider(server.ws, room, doc, {
    WebSocketPolyfill: WebSocket,
    connect: false,
    disableBc: true, // otherwise clients in this one process sync with each other directly, without the server
  });
  provider.maxBackoffTime = 60_000;

  // messages the editor knows besides sync and awareness: 5 = initialized, 6 = heartbeat.
  // the JS server's heartbeat is type 200.
  const received = [];
  for (const type of [5, 6, 200]) provider.messageHandlers[type] = () => received.push(type);
  const text = doc.getText("codemirror");
  const textWhenInitialized = []; // what the editor would show when it hears "initialized"
  provider.messageHandlers[5] = () => (received.push(5), textWhenInitialized.push(text.toString()));

  let disconnects = 0;
  provider.on("connection-close", () => disconnects++);

  if (user) provider.awareness.setLocalStateField("user", { name: user });
  const synced = new Promise((resolve) => provider.on("sync", (isSynced) => isSynced && resolve()));
  provider.connect();
  await synced;

  return {
    text,
    textWhenInitialized,
    oldStyleComments: doc.getMap(""), // before comments moved into live-reviews
    reviews: doc.getMap("live-reviews"),
    awareness: provider.awareness, // who is here and where their cursor is
    received,
    disconnects: () => disconnects,
    // names of the users the server told us about
    users: () => [...provider.awareness.getStates().values()].map((state) => state.user?.name).filter(Boolean),
    // what the editor sends when it opens a file: "fill the document with this text, if it's new"
    async seed(text) {
      const before = received.filter((type) => type === 5).length;
      provider.ws.send(Uint8Array.of(4, ...new TextEncoder().encode(text)));
      await eventually(() => assert.equal(received.filter((type) => type === 5).length, before + 1, "no 'initialized' reply"));
    },
    close() {
      provider.destroy();
      provider.awareness.destroy(); // destroy() leaves its timer running, which keeps node alive
    },
  };
}

// opens `<repo>?status` like the editor's useWatchChanges.js
export async function watchStatuses(server, repo) {
  const socket = new WebSocket(`${server.ws}/${repo}?status`);
  const lists = [];
  socket.on("message", (data) => lists.push(JSON.parse(data.toString())));
  await eventually(() => assert.ok(lists.length > 0, "no status list received"));
  return {
    latest: () => lists.at(-1),
    clear: (doc) => socket.send(doc),
    close: () => socket.close(),
  };
}

// a PATCH /connections/<room>?users=... request, like Redmine sends
export async function keepOnlyUsers(server, room, users) {
  const query = users === undefined ? "" : `?users=${users}`;
  const response = await fetch(`${server.http}/connections/${room}${query}`, { method: "PATCH" });
  return { status: response.status, body: await response.text() };
}

// retries `check` until it stops throwing (or 3 seconds pass, then throws its last error)
export async function eventually(check, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await sleep(20);
    }
  }
}

// deletes the database but keeps its logs folder, so CI can upload the servers' logs
export function removeDatabase(db) {
  if (!existsSync(db)) return;
  for (const entry of readdirSync(db)) {
    if (entry !== "logs") rmSync(join(db, entry), { recursive: true, force: true });
  }
}

async function freePort() {
  const probe = net.createServer().listen(0);
  await once(probe, "listening");
  const { port } = probe.address();
  probe.close();
  return port;
}

// The image is pulled on its first start, so this waits up to 3 minutes,
// but stops early if the server exits (e.g. the image can't be pulled)
async function waitUntilUp(url, process_) {
  const deadline = Date.now() + 180_000;
  while (process_.exitCode === null && process_.signalCode === null) {
    try {
      return await fetch(url);
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await sleep(20);
    }
  }
  throw new Error(`the server exited before accepting connections (${process_.exitCode ?? process_.signalCode})`);
}
