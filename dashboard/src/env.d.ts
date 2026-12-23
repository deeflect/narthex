declare namespace App {
  interface Locals {
    /** The live session. Null only on the sign-in page and its calls. */
    token: string | null;
    session: import("./lib/api").Session["state"];
  }
}
