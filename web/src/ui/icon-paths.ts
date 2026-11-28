/**
 * AnywhereAI line icons — our own set (2026-11-26), replacing the most visible lucide glyphs.
 * Grid 24, stroke 1.6, round caps and joins, rounder corners and fewer strokes than lucide; colour = currentColor.
 * Each value is the inner SVG markup. Strokes inherit from the <svg>; filled details carry their own fill/stroke.
 * No stars anywhere: our own agents use the A-with-dot mark ("Ai").
 */
const DOT = (cx: number, cy: number, r = 1.15) => `<circle cx="${cx}" cy="${cy}" r="${r}" fill="currentColor" stroke="none"/>`

export const ICON_PATHS = {
  /* ---------- brand ---------- */
  /** The AnywhereAI mark: a ribbon A whose ends loop out below the bar, plus the dot of an i above the right leg ("Ai"). */
  mark: `<path d="M8.4 18.6 10.5 7.6c.35-1.9 2.65-1.9 3 0l2.1 11"/><path d="M8.4 18.6c-1.9 1.1-4 .3-4.3-1.5-.4-2.3 1.5-4.2 4.2-4.3h7.4c2.7.1 4.6 2 4.2 4.3-.3 1.8-2.4 2.6-4.3 1.5"/>${DOT(18.3, 7.3, 1.45)}`,

  /* ---------- navigation ---------- */
  home: `<path d="M4.5 10.4 11 5a1.6 1.6 0 0 1 2 0l6.5 5.4V18.5a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2z"/><path d="M9.8 20.5v-4.3a2.2 2.2 0 0 1 4.4 0v4.3"/>`,
  inbox: `<path d="M3.8 13.2 6.3 6.6A2.2 2.2 0 0 1 8.4 5.2h7.2a2.2 2.2 0 0 1 2.1 1.4l2.5 6.6V17a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 3.8 17z"/><path d="M3.8 13.2h3.8c.5 0 .9.3 1.1.7l.4.8c.2.4.6.7 1.1.7h3.6c.5 0 .9-.3 1.1-.7l.4-.8c.2-.4.6-.7 1.1-.7h3.8"/>`,
  chat: `<path d="M12 4.6c4.6 0 8 2.9 8 6.6s-3.4 6.6-8 6.6c-.95 0-1.86-.12-2.7-.35L5.2 19.6l.95-3.4C4.8 15 4 13.2 4 11.2 4 7.5 7.4 4.6 12 4.6z"/>`,
  docs: `<path d="M13.6 3.6H7.8a2 2 0 0 0-2 2v12.8a2 2 0 0 0 2 2h8.4a2 2 0 0 0 2-2V8.2z"/><path d="M13.4 3.8v3.4a1.2 1.2 0 0 0 1.2 1.2H18"/><path d="M9 12.6h6M9 16h4"/>`,
  calendar: `<rect x="4" y="5.4" width="16" height="14.6" rx="2.6"/><path d="M4 10.2h16M8.6 3.6v3.4M15.4 3.6v3.4"/>${DOT(8.8, 14.4, 1)}${DOT(12, 14.4, 1)}`,
  more: `${DOT(6, 12, 1.4)}${DOT(12, 12, 1.4)}${DOT(18, 12, 1.4)}`,
  sources: `<path d="M8.6 8.6a4.8 4.8 0 0 0 0 6.8M15.4 8.6a4.8 4.8 0 0 1 0 6.8M5.8 5.8a8.8 8.8 0 0 0 0 12.4M18.2 5.8a8.8 8.8 0 0 1 0 12.4"/>${DOT(12, 12, 1.5)}`,
  settings: `<path d="M4 7.5h8.5M16.5 7.5H20M4 16.5h3.5M11.5 16.5H20"/><circle cx="14.5" cy="7.5" r="2"/><circle cx="9.5" cy="16.5" r="2"/>`,
  bell: `<path d="M6.6 16.2V11a5.4 5.4 0 0 1 10.8 0v5.2l1.4 1.6H5.2z"/><path d="M10.2 20.2a2 2 0 0 0 3.6 0"/>`,

  /* ---------- agents and devices ---------- */
  bot: `<rect x="5" y="8.2" width="14" height="11" rx="3.6"/><path d="M12 8.2V5.2M3.2 12.8v2.4M20.8 12.8v2.4"/>${DOT(12, 4.4, 1)}${DOT(9.5, 13.6, 1.1)}${DOT(14.5, 13.6, 1.1)}`,
  terminal: `<rect x="3.6" y="5" width="16.8" height="14" rx="2.8"/><path d="m7.6 10 2.4 2-2.4 2M12.6 14.4h3.8"/>`,
  laptop: `<rect x="5" y="5.4" width="14" height="9.8" rx="2"/><path d="M3.2 18.6h17.6"/>`,
  phone: `<rect x="7" y="3.2" width="10" height="17.6" rx="2.6"/><path d="M10.8 17.6h2.4"/>`,
  server: `<rect x="4.2" y="4.6" width="15.6" height="6" rx="2"/><rect x="4.2" y="13.4" width="15.6" height="6" rx="2"/>${DOT(8, 7.6, 0.9)}${DOT(8, 16.4, 0.9)}`,
  plug: `<path d="M9 3.6v3.8M15 3.6v3.8M7 7.4h10v2.8a5 5 0 0 1-10 0z"/><path d="M12 15.2v5.2"/>`,

  /* ---------- actions ---------- */
  plus: `<path d="M12 5.2v13.6M5.2 12h13.6"/>`,
  compose: `<path d="M11.6 4.6H7a2.4 2.4 0 0 0-2.4 2.4v10A2.4 2.4 0 0 0 7 19.4h10a2.4 2.4 0 0 0 2.4-2.4v-4.6"/><path d="M16.6 4.4a1.9 1.9 0 0 1 2.7 2.7l-6.6 6.6-3.4.8.8-3.4z"/>`,
  search: `<circle cx="10.8" cy="10.8" r="6.2"/><path d="m15.4 15.4 4.4 4.4"/>`,
  send: `<path d="M12 18.8V5.6M6.6 11 12 5.6l5.4 5.4"/>`,
  mic: `<rect x="9" y="3.6" width="6" height="10.6" rx="3"/><path d="M5.8 11.4a6.2 6.2 0 0 0 12.4 0M12 17.6v2.8"/>`,
  attach: `<path d="M16.4 11.4 11 16.8a3.4 3.4 0 0 1-4.8-4.8l6-6a2.3 2.3 0 0 1 3.2 3.2l-5.8 5.8a1.1 1.1 0 0 1-1.6-1.6l5.2-5.2"/>`,
  check: `<path d="m5.4 12.6 4.2 4.2 9-9.2"/>`,
  close: `<path d="m6.6 6.6 10.8 10.8M17.4 6.6 6.6 17.4"/>`,
  chevronLeft: `<path d="m14.6 5.8-6.2 6.2 6.2 6.2"/>`,
  chevronRight: `<path d="m9.4 5.8 6.2 6.2-6.2 6.2"/>`,
  chevronDown: `<path d="m5.8 9.4 6.2 6.2 6.2-6.2"/>`,
  copy: `<rect x="8.6" y="8.6" width="11" height="11" rx="2.4"/><path d="M15.4 8.6V6.8a2.4 2.4 0 0 0-2.4-2.4H6.8a2.4 2.4 0 0 0-2.4 2.4V13a2.4 2.4 0 0 0 2.4 2.4h1.8"/>`,
  edit: `<path d="M15.2 5.2a2.1 2.1 0 0 1 3 3L8.6 17.8l-4 1 1-4z"/><path d="m13.6 6.8 3 3"/>`,
  archive: `<rect x="3.6" y="4.6" width="16.8" height="4.6" rx="1.6"/><path d="M5.2 9.2v8.2a2 2 0 0 0 2 2h9.6a2 2 0 0 0 2-2V9.2M10 13h4"/>`,
  pin: `<path d="M9 4h6M10.2 4v5.4l-2.6 3.8h8.8l-2.6-3.8V4M12 13.2v6.8"/>`,
  fork: `<circle cx="6.6" cy="5.6" r="2"/><circle cx="17.4" cy="5.6" r="2"/><circle cx="12" cy="18.4" r="2"/><path d="M6.6 7.6v1.2a3 3 0 0 0 3 3h4.8a3 3 0 0 0 3-3V7.6M12 11.8v4.6"/>`,
  trash: `<path d="M4.6 7h14.8M9.6 7V5.4c0-.55.45-1 1-1h2.8c.55 0 1 .45 1 1V7M6.6 7l.85 11.6a2 2 0 0 0 2 1.8h5.1a2 2 0 0 0 2-1.8L17.4 7"/>`,
  folder: `<path d="M3.6 7.6a2.2 2.2 0 0 1 2.2-2.2h3.4c.6 0 1.1.25 1.5.7l1.2 1.4h6.3a2.2 2.2 0 0 1 2.2 2.2v7.5a2.2 2.2 0 0 1-2.2 2.2H5.8a2.2 2.2 0 0 1-2.2-2.2z"/>`,
  refresh: `<path d="M19 12a7 7 0 1 1-2.05-4.95"/><path d="M19.2 4.6v3.6h-3.6"/>`,
  sliders: `<path d="M4 7.5h8.5M16.5 7.5H20M4 16.5h3.5M11.5 16.5H20"/><circle cx="14.5" cy="7.5" r="2"/><circle cx="9.5" cy="16.5" r="2"/>`,
  globe: `<circle cx="12" cy="12" r="8.2"/><path d="M3.8 12h16.4M12 3.8c2.3 2.3 3.4 5 3.4 8.2s-1.1 5.9-3.4 8.2c-2.3-2.3-3.4-5-3.4-8.2s1.1-5.9 3.4-8.2z"/>`,
  lock: `<rect x="5.2" y="10.4" width="13.6" height="9.6" rx="2.4"/><path d="M8.4 10.4V8a3.6 3.6 0 0 1 7.2 0v2.4"/>`,
  info: `<circle cx="12" cy="12" r="8.2"/><path d="M12 11v5"/>${DOT(12, 8, 1)}`,
  warn: `<path d="M10.6 5.2a1.6 1.6 0 0 1 2.8 0l6.6 11.6a1.6 1.6 0 0 1-1.4 2.4H5.4A1.6 1.6 0 0 1 4 16.8z"/><path d="M12 9.6v3.6"/>${DOT(12, 16.2, 1)}`,
  /** Circle + exclamation: "this session ran into a problem" (session-row error mark). */
  alert: `<circle cx="12" cy="12" r="8.2"/><path d="M12 8.1v4.8"/>${DOT(12, 16.1, 1)}`,
} as const

export type IconName = keyof typeof ICON_PATHS
