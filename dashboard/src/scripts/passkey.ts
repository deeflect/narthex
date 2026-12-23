import {
  startAuthentication,
  startRegistration,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";
import type { ErrorCode } from "../lib/api";

class Refused extends Error {
  constructor(readonly code: ErrorCode) {
    super(code);
  }
}
async function call<T>(step: string, body: object): Promise<T> {
  const res = await fetch(`/api/auth/${step}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data: unknown = await res.json().catch(() => null);
  if (!res.ok || !data) throw new Refused((data as { error?: ErrorCode } | null)?.error ?? "failed");
  return data as T;
}
/** `use` signs in. `create` needs a setup code. `add` needs a live session. */
async function run(form: HTMLFormElement) {
  const { code, name } = Object.fromEntries(new FormData(form));
  if (form.dataset.passkey === "use") {
    const optionsJSON = await call<PublicKeyCredentialRequestOptionsJSON>("login-options", {});
    return call("login", { response: await startAuthentication({ optionsJSON }) });
  }
  const optionsJSON = await call<PublicKeyCredentialCreationOptionsJSON>("register-options", { code });
  return call("register", { name, response: await startRegistration({ optionsJSON }) });
}
for (const form of document.querySelectorAll<HTMLFormElement>("form[data-passkey]")) {
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = form.querySelector('button[type="submit"]');
    if (button?.ariaBusy === "true") return;
    if (button) button.ariaBusy = "true";
    const add = form.dataset.passkey === "add";
    const here = new URL(location.href);
    try {
      await run(form);
      location.assign(add ? "/settings?done=passkey-added" : "/");
    } catch (error) {
      if (button) button.ariaBusy = null;
      const why = error instanceof Error ? error.name : "";
      // Closing the browser's own window is a choice, not a mistake.
      if (why === "NotAllowedError" || why === "AbortError") return;
      here.searchParams.delete("done");
      here.searchParams.set("error", error instanceof Refused ? error.code : why === "InvalidStateError" ? "already_here" : "failed");
      location.replace(here);
    }
  });
}
