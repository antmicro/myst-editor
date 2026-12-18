import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import {
  buildRustServer,
  eventually,
  keepOnlyUsers,
  newDatabase,
  openDocument,
  removeDatabase,
  restart,
  sleep,
  startServer,
  watchStatuses,
} from "./helpers.mjs";

const REPO = "repositories/myrepo";
const GIT_DOC = `${REPO}/main/abc123/docs/intro.md`; // a git-backed document: <repo>/<branch>/<commit>/<file>

before(buildRustServer);

for (const kind of ["js", "rust"]) {
  describe(`${kind} server`, () => {
    let server;
    const opened = [];
    const open = async (room, options) => {
      const document = await openDocument(server, room, options);
      opened.push(document);
      return document;
    };

    before(async () => (server = await startServer(kind)));
    after(async () => {
      opened.forEach((document) => document.close());
      await server.stop();
      removeDatabase(server.db);
    });

    describe("normal documents", () => {
      test("two people editing the same document see each other's text", async () => {
        const alice = await open("shared-doc");
        const bob = await open("shared-doc");

        alice.text.insert(0, "Hello from Alice. ");
        await eventually(() => assert.equal(bob.text.toString(), "Hello from Alice. "));

        bob.text.insert(bob.text.length, "Hi from Bob!");
        await eventually(() => assert.equal(alice.text.toString(), "Hello from Alice. Hi from Bob!"));
      });

      test("someone who joins later gets the whole document", async () => {
        const alice = await open("late-join-doc");
        alice.text.insert(0, "written before Bob came");
        await sleep(200);

        const bob = await open("late-join-doc");
        assert.equal(bob.text.toString(), "written before Bob came");
      });

      test("the first person to open a file seeds the document with its text, only once", async () => {
        const alice = await open("seeded-doc");
        await alice.seed("# Title from the file");
        await eventually(() => assert.equal(alice.text.toString(), "# Title from the file"));

        const bob = await open("seeded-doc");
        await bob.seed("# Another version of the file");
        await sleep(200);
        assert.equal(bob.text.toString(), "# Title from the file");
      });

      test("when the editor hears 'initialized', it already has the seeded text", async () => {
        const alice = await open("ready-doc");
        await alice.seed("# Title from the file");
        assert.deepEqual(alice.textWhenInitialized, ["# Title from the file"]);
      });

      test("people see who else is in the document", async () => {
        const alice = await open("presence-doc", { user: "alice" });
        await open("presence-doc", { user: "bob" });

        await eventually(() => assert.deepEqual(alice.users().sort(), ["alice", "bob"]));
      });

      test("an idle connection keeps getting heartbeats", async () => {
        const alice = await open("idle-doc");
        await sleep(2500);

        const heartbeats = alice.received.filter((type) => type === 6 || type === 200);
        assert.ok(heartbeats.length >= 1, "no heartbeat in 2.5 seconds");
      });

      test("a document is still there after the server restarts", async () => {
        const alice = await open("restart-doc");
        alice.text.insert(0, "saved to the database");
        await sleep(200);

        server = await restart(server);
        const bob = await open("restart-doc");
        assert.equal(bob.text.toString(), "saved to the database");
      });
    });

    describe("dropping connections (PATCH /connections)", () => {
      test("only the listed users stay connected", async () => {
        const alice = await open("access-doc", { user: "alice" });
        const bob = await open("access-doc", { user: "bob" });
        await sleep(200);

        const response = await keepOnlyUsers(server, "access-doc", "alice,carol");
        assert.deepEqual(response, { status: 200, body: "okay" });

        await eventually(() => assert.ok(bob.disconnects() > 0, "bob is still connected"));
        assert.equal(alice.disconnects(), 0);
      });

      test("an unknown room is a 404", async () => {
        const response = await keepOnlyUsers(server, "no-such-room", "alice");
        assert.deepEqual(response, { status: 404, body: "Room no-such-room does not exist" });
      });

      test("a request without users is a 400", async () => {
        await open("no-users-doc");
        const response = await keepOnlyUsers(server, "no-users-doc", undefined);
        assert.deepEqual(response, { status: 400, body: "No users were supplied" });
      });

      test("any other request is a 404", async () => {
        const response = await fetch(`${server.http}/something-else`);
        assert.deepEqual({ status: response.status, body: await response.text() }, { status: 404, body: "Unknown endpoint" });
      });
    });

    describe("git-backed documents (the ?status socket)", () => {
      test("a repo without changes has an empty list", async () => {
        const statuses = await watchStatuses(server, "repositories/untouched");
        assert.deepEqual(statuses.latest(), {});
        statuses.close();
      });

      test("seeding a document is not a change, but editing it is", async () => {
        const doc = `${REPO}/main/abc123/docs/edited.md`;
        const statuses = await watchStatuses(server, REPO);
        const alice = await open(doc);

        await alice.seed("# Text from git");
        await sleep(300);
        assert.equal(statuses.latest()[doc], undefined, "the seed was counted as a change");

        alice.text.insert(0, "edited ");
        await eventually(() => assert.deepEqual(statuses.latest()[doc], { text: true }));
        statuses.close();
      });

      test("reviews mark a document while there are any", async () => {
        const doc = `${REPO}/main/abc123/docs/reviewed.md`;
        const statuses = await watchStatuses(server, REPO);
        const alice = await open(doc);
        await alice.seed("# Text from git");

        alice.reviews.set("review-1", "a review");
        alice.reviews.set("review-2", "another review");
        await eventually(() => assert.deepEqual(statuses.latest()[doc], { reviews: true }));

        alice.reviews.delete("review-1");
        await sleep(200);
        assert.deepEqual(statuses.latest()[doc], { reviews: true }, "one review is still there");

        alice.reviews.delete("review-2");
        await eventually(() => assert.equal(statuses.latest()[doc], undefined));
        statuses.close();
      });

      test(
        "old-style comments are not a change",
        { skip: kind === "js" && "the JS server still counts them" },
        async () => {
          const doc = `${REPO}/main/abc123/docs/old-comments.md`;
          const statuses = await watchStatuses(server, REPO);
          const alice = await open(doc);
          await alice.seed("# Text from git");

          alice.oldStyleComments.set("comment-1", "a comment");
          await sleep(300);
          assert.equal(statuses.latest()[doc], undefined);
          statuses.close();
        },
      );

      test("sending a document's name clears it, like after a commit", async () => {
        const doc = `${REPO}/main/abc123/docs/committed.md`;
        const statuses = await watchStatuses(server, REPO);
        const alice = await open(doc);
        await alice.seed("# Text from git");
        alice.text.insert(0, "edited ");
        await eventually(() => assert.deepEqual(statuses.latest()[doc], { text: true }));

        statuses.clear(doc);
        await eventually(() => assert.equal(statuses.latest()[doc], undefined));
        statuses.close();
      });

      // the JS server reads the saved list once per change, so two changes at once overwrite each other
      test(
        "a text edit and a review at the same moment are both counted",
        { skip: kind === "js" && "the JS server loses one of the two" },
        async () => {
          const doc = `${REPO}/main/abc123/docs/busy.md`;
          const statuses = await watchStatuses(server, REPO);
          const alice = await open(doc);
          await alice.seed("# Text from git");

          alice.text.insert(0, "edited ");
          alice.reviews.set("review-1", "a review");
          await eventually(() => assert.deepEqual(statuses.latest()[doc], { reviews: true, text: true }));
          statuses.close();
        },
      );

      test("the list is still there after the server restarts", async () => {
        const doc = `${REPO}/main/abc123/docs/remembered.md`;
        const alice = await open(doc);
        await alice.seed("# Text from git");
        alice.text.insert(0, "edited ");
        await sleep(300);

        server = await restart(server);
        const statuses = await watchStatuses(server, REPO);
        assert.deepEqual(statuses.latest()[doc], { text: true });
        statuses.close();
      });
    });
  });
}

// the Rust server replaces the JS one on the same database, and could be switched back.
for (const [from, to] of [
  ["js", "rust"],
  ["rust", "js"],
]) {
  describe(`switching from the ${from} server to the ${to} server`, () => {
    test(`the ${to} server opens documents and statuses saved by the ${from} server`, async (t) => {
      const db = newDatabase();
      const cleanup = [];
      t.after(async () => {
        for (const step of cleanup.reverse()) await step();
        removeDatabase(db);
      });

      // 1. people work on the old server
      const oldServer = await startServer(from, db);
      const notes = await openDocument(oldServer, "meeting-notes");
      notes.text.insert(0, "Agenda: rewrite the server");
      const intro = await openDocument(oldServer, GIT_DOC);
      await intro.seed("# Intro");
      await eventually(() => assert.equal(intro.text.toString(), "# Intro"));
      intro.text.insert(intro.text.length, "\nmore text");
      await sleep(300); // the JS server can't take two status changes at once, see above
      intro.reviews.set("review-1", "looks good");
      await sleep(300);
      notes.close();
      intro.close();
      await oldServer.stop();

      // 2. the new server opens the same database
      const newServer = await startServer(to, db);
      cleanup.push(() => newServer.stop());
      const notesAgain = await openDocument(newServer, "meeting-notes");
      const introAgain = await openDocument(newServer, GIT_DOC);
      const statuses = await watchStatuses(newServer, REPO);
      cleanup.push(() => (notesAgain.close(), introAgain.close(), statuses.close()));

      assert.equal(notesAgain.text.toString(), "Agenda: rewrite the server");
      assert.equal(introAgain.text.toString(), "# Intro\nmore text");
      assert.equal(introAgain.reviews.get("review-1"), "looks good");
      assert.deepEqual(statuses.latest(), { [GIT_DOC]: { reviews: true, text: true } });

      // 3. and keeps working with it
      notesAgain.text.insert(0, "Updated. ");
      await sleep(300);
      notesAgain.close();
      const notesThirdTime = await openDocument(newServer, "meeting-notes");
      cleanup.push(() => notesThirdTime.close());
      assert.equal(notesThirdTime.text.toString(), "Updated. Agenda: rewrite the server");
    });
  });
}
