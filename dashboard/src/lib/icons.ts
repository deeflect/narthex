/** Lucide, 24 grid, drawn at 1.75. */
export const icons = {
  search: "m21 21-4.3-4.3M19 11a8 8 0 1 1-16 0a8 8 0 0 1 16 0",
  plus: "M5 12h14M12 5v14",
  "arrow-up-right": "M7 7h10v10M7 17L17 7",
  "chevron-right": "m9 18l6-6l-6-6",
  copy: "M10 8h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2",
  check: "M20 6L9 17l-5-5",
  alert: "m21.73 18l-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3M12 9v4m0 4h.01",
  "arrow-down": "M12 5v14m7-7l-7 7l-7-7",
  "chevron-left": "m15 18l-6-6l6-6",
  "chevron-down": "m6 9l6 6l6-6",
  key: "M2.6 17.4A2 2 0 0 0 2 18.8V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.2a2 2 0 0 0 1.4-.6l.8-.8a6.5 6.5 0 1 0-4-4zM16.5 7.5h.01",
  laptop: "M18 5a2 2 0 0 1 2 2v8.5a2 2 0 0 0 .2.9l1.1 2.1a1 1 0 0 1-.9 1.5H3.6a1 1 0 0 1-.9-1.5l1.1-2.1a2 2 0 0 0 .2-.9V7a2 2 0 0 1 2-2zM20 16H4",
  phone: "M8 2h8a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2M12 18h.01",
  cloud: "M17.5 19H9a7 7 0 1 1 6.7-9h1.8a4.5 4.5 0 1 1 0 9",
  close: "M18 6L6 18M6 6l12 12",
} as const;
export type IconName = keyof typeof icons;
