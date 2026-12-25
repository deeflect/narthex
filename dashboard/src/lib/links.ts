import type { Period } from "./api";

/** Every address in one place. */
export const links = {
  overview: "/",
  /** The door with one agent picked. `query` keeps the period. */
  agent: (name: string, query = "") => `/?${new URLSearchParams({ ...Object.fromEntries(new URLSearchParams(query)), agent: name })}`,
  sites: "/sites",
  site: (host: string) => `/sites/${host}`,
  add: "/sites/new",
  agents: "/agents",
  settings: "/settings",
  icon: (host: string) => `/api/icon?host=${host}`,
};
export const periods: { id: Period; label: string }[] = [
  { id: "24h", label: "24 hours" },
  { id: "7d", label: "7 days" },
  { id: "30d", label: "30 days" },
];
