import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import "./workers.mjs";

// Signatures are the library's work. `during` runs while one is being checked.
let during = () => {};
globalThis.__verify = async (kind, { response }) => {
  await during();
  return kind === "in"
    ? { verified: true, authenticationInfo: { newCounter: response.counter } }
    : { verified: true, registrationInfo: { credential: { id: response.id, publicKey: new Uint8Array([1]), counter: 0 } } };
};
const { Auth, sha256 } = await import("../worker/auth.ts");

const site = { host: "n.test", origin: "https://n.test", name: "Chrome on Mac", device: "laptop" };
async function setup() {
  during = () => {};
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec(text, ...args) {
      if (!args.length && /;\s*\S/.test(text)) return db.exec(text);
      const out = db.prepare(text).all(...args.map((a) => (a instanceof ArrayBuffer ? new Uint8Array(a) : a)));
      return { toArray: () => out };
    },
  };
  const transactionSync = (run) => {
    db.exec("BEGIN");
    try {
      const out = run();
      db.exec("COMMIT");
      return out;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  };
  const env = { SETUP_CODE: `${await sha256("CODE")}.${Date.now() + 60_000}` };
  const auth = new Auth({ storage: { sql, transactionSync } }, env);
  const signed = ({ challenge }, id, counter = 0) => ({ id, counter, response: { clientDataJSON: btoa(JSON.stringify({ challenge })) } });
  const add = async (id, token = null) => {
    const options = await auth.registerOptions(token, "code", site);
    return options.error ? options : auth.register(token, signed(options, id), "", site);
  };
  const enter = async (id, counter) => auth.login(signed(await auth.loginOptions(site), id, counter), site);
  const count = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  return { db, env, auth, signed, add, enter, count };
}

test("a setup code opens the door once", async () => {
  const { auth, add, signed, count } = await setup();
  const late = signed(await auth.registerOptions(null, "code", site), "late");
  const { token } = await add("a");
  assert.deepEqual(await auth.register(null, late, "", site), { error: "bad_code" });
  assert.equal(await auth.state(token), "in");
  assert.deepEqual(await add("b"), { error: "bad_code" });
  assert.deepEqual(await add("b", token), { token }, "a live session is kept");
  assert.equal(count("passkey"), 2);
});

test("a passkey that cannot be saved does not use up the code", async () => {
  const { auth, signed, count, db } = await setup();
  db.exec("INSERT INTO passkey VALUES ('a', x'01', 0, '[]', 'a', 'laptop', 0, 0)");
  const again = signed(await auth.registerOptions(null, "code", site), "a");
  assert.deepEqual(await auth.register(null, again, "", site), { error: "failed" });
  assert.equal(count("used_code"), 0);
});

test("register checks the code and the session again after the signature", async () => {
  const one = await setup();
  during = () => void (one.env.SETUP_CODE = "changed." + (Date.now() + 60_000));
  assert.deepEqual(await one.add("a"), { error: "bad_code" });
  assert.equal(one.count("passkey"), 0);

  const two = await setup();
  const { token } = await two.add("a");
  during = () => two.auth.logout(token);
  assert.deepEqual(await two.add("b", token), { error: "signed_out" });
  assert.equal(two.count("passkey"), 1);
});

test("a session that ended is not handed back with a code", async () => {
  const { auth, signed, db } = await setup();
  const response = signed(await auth.registerOptions(null, "code", site), "a");
  db.exec("INSERT INTO passkey VALUES ('old', x'01', 0, '[]', 'old', 'laptop', 0, 0)");
  const { token } = await auth.open("old", site);
  during = () => auth.logout(token);
  const made = await auth.register(token, response, "", site);
  assert.ok(made.token && made.token !== token);
  during = () => {};
  assert.equal(await auth.state(made.token), "in");
});

test("login keeps the highest counter and makes no session for a removed passkey", async () => {
  const { auth, add, enter, count, db } = await setup();
  await add("a");
  during = () => void db.exec("UPDATE passkey SET counter = 9");
  assert.ok((await enter("a", 5)).token);
  assert.equal(db.prepare("SELECT counter FROM passkey").get().counter, 9);
  const before = count("session");
  during = () => void db.exec("DELETE FROM passkey");
  assert.deepEqual(await enter("a", 10), { error: "unknown_passkey" });
  assert.deepEqual(await auth.open("a", site), { error: "unknown_passkey" });
  assert.equal(count("session"), before);
});

test("a flood of sign-in challenges leaves registration alone", async () => {
  const { auth, signed, count } = await setup();
  const options = await auth.registerOptions(null, "code", site);
  for (let i = 0; i < 1100; i++) await auth.loginOptions(site);
  assert.equal(count("challenge"), 1001);
  assert.ok((await auth.register(null, signed(options, "a"), "", site)).token);
});

test("a session that ends while its token is hashed changes nothing", async () => {
  const { auth, add, count, db } = await setup();
  const { token } = await add("a");
  await add("b", token);
  await auth.open("b", site);
  for (const act of [() => auth.remove(token, "b"), () => auth.clearOthers(token)]) {
    const row = db.prepare("SELECT * FROM session WHERE passkey = 'a'").get();
    const done = act();
    db.exec("DELETE FROM session WHERE passkey = 'a'");
    assert.deepEqual(await done, { error: "signed_out" });
    assert.equal(count("passkey"), 2);
    assert.equal(count("session"), 1);
    db.prepare("INSERT INTO session VALUES (?, ?, ?, ?, ?, ?)").run(...Object.values(row));
  }
  db.exec("UPDATE session SET expires = 1 WHERE passkey = 'a'");
  assert.deepEqual(await auth.remove(token, "b"), { error: "signed_out" });
  assert.deepEqual(await auth.clearOthers(token), { error: "signed_out" });
});

test("a live session removes a passkey with its sessions, or nothing at all", async () => {
  const { auth, add, count, db } = await setup();
  const { token } = await add("a");
  assert.deepEqual(await auth.remove(token, "a"), { error: "last_passkey" });
  await add("b", token);
  await auth.open("b", site);
  assert.deepEqual(await auth.remove(token, null), { error: "not_found" });

  db.exec("CREATE TRIGGER stuck BEFORE DELETE ON session BEGIN SELECT RAISE(ABORT, 'stuck'); END");
  await assert.rejects(auth.remove(token, "b"), /stuck/);
  assert.equal(count("passkey"), 2, "the passkey is back");
  db.exec("DROP TRIGGER stuck");

  assert.equal(await auth.remove(token, "b"), null);
  assert.equal(count("passkey"), 1);
  assert.equal(count("session"), 1);
  await auth.open("a", site);
  assert.equal(await auth.clearOthers(token), null);
  assert.equal(count("session"), 1);
  assert.equal(await auth.state(token), "in");
});

test("old challenges are found in the index alone", async (t) => {
  const { auth, db } = await setup();
  const exec = t.mock.method(auth.sql, "exec").mock;
  await auth.loginOptions(site);
  const prune = exec.calls.map((c) => c.arguments[0]).find((text) => text.includes("OFFSET"));
  assert.match(JSON.stringify(db.prepare("EXPLAIN QUERY PLAN " + prune).all("in")), /COVERING INDEX challenge_kind_expires/);
});

test("lookups by expiry and passkey use an index", async () => {
  const { db } = await setup();
  for (const [sql, index] of [
    ["DELETE FROM challenge WHERE expires < 1", "challenge_expires"],
    ["SELECT value FROM challenge WHERE kind = 'in' ORDER BY expires DESC", "challenge_kind_expires"],
    ["DELETE FROM session WHERE expires < 1", "session_expires"],
    ["DELETE FROM session WHERE passkey = 'a'", "session_passkey"],
  ])
    assert.match(JSON.stringify(db.prepare("EXPLAIN QUERY PLAN " + sql).all()), new RegExp(index + "\\b"));
});
