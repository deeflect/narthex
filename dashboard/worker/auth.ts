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
    `);
  }
  private all<T extends Row>(query: string, ...args: SqlStorageValue[]) {
    return this.sql.exec<T>(query, ...args).toArray();
  }
  private passkeys() {
    return Number(this.all("SELECT COUNT(*) AS n FROM passkey")[0].n);
  }
  private remember(value: string, kind: "in" | "new", code: string | null = null) {
    this.sql.exec("DELETE FROM challenge WHERE expires < ?", Date.now());
    // Signed-out callers can ask for challenges, so keep only the newest thousand.
    this.sql.exec("DELETE FROM challenge WHERE value NOT IN (SELECT value FROM challenge ORDER BY expires DESC LIMIT 999)");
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
  private async open(passkey: string, site: Site): Promise<SignedIn> {
    const token = hex(crypto.getRandomValues(new Uint8Array(32)).buffer),
      hash = await sha256(token),
      now = Date.now();
    this.sql.exec("DELETE FROM session WHERE expires < ?", now);
    this.sql.exec("INSERT INTO session VALUES (?, ?, ?, ?, ?, ?)", hash, passkey, site.name, site.device, now, now + sessionDays * day);
    return { token };
  }
  /** SETUP_CODE is "<sha256 of the code>.<expiry in ms>", written by `npm run setup-code`. */
  private async codeHash(code: unknown) {
    const [want, until] = (this.env.SETUP_CODE ?? "").split(".");
    if (typeof code !== "string" || !want || !(Number(until) > Date.now())) return null;
    const hash = await sha256(code.toUpperCase().replace(/[^A-Z0-9]/g, ""));
    return hash === want && !this.used(hash) ? hash : null;
  }
  private used(hash: string) {
    return this.all("SELECT hash FROM used_code WHERE hash = ?", hash).length > 0;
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
      const live = this.all("UPDATE passkey SET counter = ?, used = ? WHERE id = ? RETURNING id", authenticationInfo.newCounter, Date.now(), row.id);
      // It may have been removed while the signature was being checked.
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
    const inside = (await this.state(token)) === "in";
    if (!asked.code && !inside) return { error: "signed_out" };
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
      // No await between these: a code opens the door once.
      if (asked.code) {
        if (this.used(asked.code)) return { error: "bad_code" };
        this.sql.exec("INSERT INTO used_code VALUES (?)", asked.code);
      }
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
      return inside && token ? { token } : await this.open(id, site);
    } catch {
      return { error: "failed" };
    }
  }
  async logout(token: string | null) {
    if (token) this.sql.exec("DELETE FROM session WHERE hash = ?", await sha256(token));
  }
  async remove(id: unknown): Promise<Failed | null> {
    if (typeof id !== "string" || !this.all("SELECT id FROM passkey WHERE id = ?", id).length) return { error: "not_found" };
    if (this.passkeys() < 2) return { error: "last_passkey" };
    this.sql.exec("DELETE FROM passkey WHERE id = ?", id);
    this.sql.exec("DELETE FROM session WHERE passkey = ?", id);
    return null;
  }
  async clearOthers(token: string) {
    this.sql.exec("DELETE FROM session WHERE hash != ?", await sha256(token));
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
