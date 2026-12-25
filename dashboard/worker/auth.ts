import { DurableObject } from "cloudflare:workers";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import type { ErrorCode, Session, Settings } from "../src/lib/api.ts";

const minute = 60_000,
  day = 86_400_000;
export const sessionDays = 30;
/** Where the request came from. A passkey only ever works on the host it was made on. */
export interface Site {
  host: string;
  origin: string;
  name: string;
  device: "laptop" | "phone";
}
type Failed = { error: ErrorCode };
type SignedIn = { token: string };
type Row = Record<string, SqlStorageValue>;

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
export const sha256 = async (text: string) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
const label = (value: unknown) => (typeof value === "string" ? value.replace(/\p{C}/gu, "").trim().slice(0, 40) : "");

/** One instance holds the passkeys and sessions, so single-use checks cannot race. */
export class Auth extends DurableObject<{ SETUP_CODE?: string }> {
  private sql = this.ctx.storage.sql;
  constructor(ctx: DurableObjectState, env: { SETUP_CODE?: string }) {
    super(ctx, env);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS passkey (id TEXT PRIMARY KEY, key BLOB NOT NULL, counter INTEGER NOT NULL, transports TEXT NOT NULL, name TEXT NOT NULL, device TEXT NOT NULL, created INTEGER NOT NULL, used INTEGER);
      CREATE TABLE IF NOT EXISTS session (hash TEXT PRIMARY KEY, passkey TEXT NOT NULL, name TEXT NOT NULL, device TEXT NOT NULL, seen INTEGER NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS challenge (value TEXT PRIMARY KEY, kind TEXT NOT NULL, code TEXT, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS used_code (hash TEXT PRIMARY KEY);
      CREATE INDEX IF NOT EXISTS challenge_expires ON challenge(expires);
      CREATE INDEX IF NOT EXISTS challenge_kind_expires ON challenge(kind, expires);
      CREATE INDEX IF NOT EXISTS session_expires ON session(expires);
      CREATE INDEX IF NOT EXISTS session_passkey ON session(passkey);
    `);
  }
  private all<T extends Row>(query: string, ...args: SqlStorageValue[]) {
    return this.sql.exec<T>(query, ...args).toArray();
  }
  private passkeys() {
    return Number(this.all("SELECT COUNT(*) AS n FROM passkey")[0].n);
  }
  private live(hash: string | null) {
    return this.all("SELECT hash FROM session WHERE hash = ? AND expires > ?", hash, Date.now()).length > 0;
  }
  private remember(value: string, kind: "in" | "new", code: string | null = null) {
    this.sql.exec("DELETE FROM challenge WHERE expires < ?", Date.now());
    // Signed-out callers can ask for challenges, so keep only the newest thousand of each kind.
    this.sql.exec("DELETE FROM challenge WHERE rowid IN (SELECT rowid FROM challenge WHERE kind = ? ORDER BY expires DESC LIMIT -1 OFFSET 999)", kind);
    this.sql.exec("INSERT INTO challenge VALUES (?, ?, ?, ?)", value, kind, code, Date.now() + 5 * minute);
  }
  /** Removes the challenge the browser signed before anything is checked, so it can never be tried twice. */
  private take(response: { response?: { clientDataJSON?: string } }, kind: "in" | "new") {
    try {
      const raw = response.response!.clientDataJSON!.replace(/-/g, "+").replace(/_/g, "/");
      const { challenge } = JSON.parse(atob(raw)) as { challenge: string };
      const [row] = this.all<{ code: string | null; expires: number }>(
        "DELETE FROM challenge WHERE value = ? AND kind = ? RETURNING code, expires",
        challenge,
        kind,
      );
      return row && row.expires > Date.now() ? { challenge, code: row.code } : null;
    } catch {
      return null;
    }
  }
  /** Fails when the passkey was removed in the meantime. */
  private async open(passkey: string, site: Site): Promise<SignedIn | Failed> {
    const token = hex(crypto.getRandomValues(new Uint8Array(32)).buffer),
      hash = await sha256(token),
      now = Date.now();
    this.sql.exec("DELETE FROM session WHERE expires < ?", now);
    const made = this.all(
      "INSERT INTO session SELECT ?, id, ?, ?, ?, ? FROM passkey WHERE id = ? RETURNING hash",
      hash,
      site.name,
      site.device,
      now,
      now + sessionDays * day,
      passkey,
    );
    return made.length ? { token } : { error: "unknown_passkey" };
  }
  /** SETUP_CODE is "<sha256 of the code>.<expiry in ms>", written by `npm run setup-code`. */
  private async codeHash(code: unknown) {
    if (typeof code !== "string") return null;
    const hash = await sha256(code.toUpperCase().replace(/[^A-Z0-9]/g, ""));
    return this.opens(hash) ? hash : null;
  }
  private opens(hash: string) {
    const [want, until] = (this.env.SETUP_CODE ?? "").split(".");
    return hash === want && Number(until) > Date.now() && !this.all("SELECT hash FROM used_code WHERE hash = ?", hash).length;
  }

  async state(token: string | null): Promise<Session["state"]> {
    if (token) {
      const hash = await sha256(token),
        now = Date.now();
      const [row] = this.all<{ seen: number }>("SELECT seen FROM session WHERE hash = ? AND expires > ?", hash, now);
      if (row) {
        if (now - row.seen > 5 * minute) this.sql.exec("UPDATE session SET seen = ? WHERE hash = ?", now, hash);
        return "in";
      }
    }
    return this.passkeys() ? "out" : "setup";
  }
  async loginOptions(site: Site) {
    const options = await generateAuthenticationOptions({ rpID: site.host, userVerification: "required" });
    this.remember(options.challenge, "in");
    return options;
  }
  async login(response: AuthenticationResponseJSON, site: Site): Promise<SignedIn | Failed> {
    const asked = this.take(response, "in");
    if (!asked) return { error: "expired" };
    const [row] = this.all<{ id: string; key: ArrayBuffer; counter: number; transports: string }>(
      "SELECT id, key, counter, transports FROM passkey WHERE id = ?",
      String(response.id),
    );
    if (!row) return { error: "unknown_passkey" };
    try {
      const { verified, authenticationInfo } = await verifyAuthenticationResponse({
        response,
        expectedChallenge: asked.challenge,
        expectedOrigin: site.origin,
        expectedRPID: site.host,
        requireUserVerification: true,
        credential: {
          id: row.id,
          publicKey: new Uint8Array(row.key),
          counter: row.counter,
          transports: JSON.parse(row.transports) as AuthenticatorTransport[],
        },
      });
      if (!verified) return { error: "failed" };
      // It may have been removed while the signature was being checked.
      const live = this.all(
        "UPDATE passkey SET counter = MAX(counter, ?), used = ? WHERE id = ? RETURNING id",
        authenticationInfo.newCounter,
        Date.now(),
        row.id,
      );
      return live.length ? await this.open(row.id, site) : { error: "unknown_passkey" };
    } catch {
      return { error: "failed" };
    }
  }
  /** Adding a passkey needs a live session or a fresh setup code. */
  async registerOptions(token: string | null, code: unknown, site: Site) {
    const inside = (await this.state(token)) === "in";
    const hash = inside ? null : await this.codeHash(code);
    if (!inside && !hash) return { error: "bad_code" as const };
    const options = await generateRegistrationOptions({
      rpName: "Narthex",
      rpID: site.host,
      userName: site.host,
      userDisplayName: "Narthex",
      userID: new TextEncoder().encode("narthex-owner"),
      attestationType: "none",
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
      excludeCredentials: this.all<{ id: string }>("SELECT id FROM passkey").map(({ id }) => ({ id })),
    });
    this.remember(options.challenge, "new", hash);
    return options;
  }
  async register(token: string | null, response: RegistrationResponseJSON, name: unknown, site: Site): Promise<SignedIn | Failed> {
    const asked = this.take(response, "new");
    if (!asked) return { error: "expired" };
    const hash = token ? await sha256(token) : null;
    if (!asked.code && !this.live(hash)) return { error: "signed_out" };
    try {
      const { verified, registrationInfo } = await verifyRegistrationResponse({
        response,
        expectedChallenge: asked.challenge,
        expectedOrigin: site.origin,
        expectedRPID: site.host,
        requireUserVerification: true,
      });
      if (!verified) return { error: "failed" };
      const { id, publicKey, counter, transports } = registrationInfo.credential;
      // Checked again, and no await until the passkey is saved: a code opens the door once.
      const live = this.live(hash);
      if (asked.code && !this.opens(asked.code)) return { error: "bad_code" };
      if (!asked.code && !live) return { error: "signed_out" };
      this.ctx.storage.transactionSync(() => {
        if (asked.code) this.sql.exec("INSERT INTO used_code VALUES (?)", asked.code);
        this.sql.exec(
          "INSERT INTO passkey VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          id,
          publicKey.slice().buffer,
          counter,
          JSON.stringify(transports ?? []),
          label(name) || site.name,
          site.device,
          Date.now(),
          Date.now(),
        );
      });
      return live && token ? { token } : await this.open(id, site);
    } catch {
      return { error: "failed" };
    }
  }
  async logout(token: string | null) {
    if (token) this.sql.exec("DELETE FROM session WHERE hash = ?", await sha256(token));
  }
  async remove(token: string, id: unknown): Promise<Failed | null> {
    const hash = await sha256(token);
    return this.ctx.storage.transactionSync((): Failed | null => {
      if (!this.live(hash)) return { error: "signed_out" };
      if (typeof id !== "string" || !this.all("SELECT id FROM passkey WHERE id = ?", id).length) return { error: "not_found" };
      if (this.passkeys() < 2) return { error: "last_passkey" };
      this.sql.exec("DELETE FROM passkey WHERE id = ?", id);
      this.sql.exec("DELETE FROM session WHERE passkey = ?", id);
      return null;
    });
  }
  async clearOthers(token: string): Promise<Failed | null> {
    const hash = await sha256(token);
    // No await from here on: the session may have ended while the token was hashed.
    if (!this.live(hash)) return { error: "signed_out" };
    this.sql.exec("DELETE FROM session WHERE hash != ?", hash);
    return null;
  }
  async settings(token: string): Promise<Omit<Settings, "token">> {
    const hash = await sha256(token),
      iso = (ms: number) => new Date(ms).toISOString();
    return {
      passkeys: this.all<{ id: string; name: string; device: "laptop" | "phone"; used: number | null }>(
        "SELECT id, name, device, used FROM passkey ORDER BY created",
      ).map(({ used, ...p }) => ({ ...p, usedAt: used ? iso(used) : null })),
      devices: this.all<{ hash: string; name: string; device: "laptop" | "phone"; seen: number }>(
        "SELECT hash, name, device, seen FROM session WHERE expires > ? ORDER BY hash = ? DESC, seen DESC LIMIT 50",
        Date.now(),
        hash,
      ).map((s) => ({ name: s.name, device: s.device, seenAt: iso(s.seen), current: s.hash === hash })),
    };
  }
}
