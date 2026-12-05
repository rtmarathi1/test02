// web/chart/icons.js — Minimalist 1.5px stroke monochrome icon set (24x24 grid)
const SVG = (body, size = 18) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const CHART_ICONS = {
  // Top Bar
  menu:       (s) => SVG(`<path d="M4 7h16M4 12h16M4 17h16"/>`, s),
  search:     (s) => SVG(`<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4 4"/>`, s),
  plusCircle: (s) => SVG(`<circle cx="12" cy="12" r="8.5"/><path d="M12 8.5v7M8.5 12h7"/>`, s),
  candles:    (s) => SVG(`<path d="M8 4v3M8 15v5M6 7h4v8H6zM16 5v4M16 16v4M14 9h4v7h-4z"/>`, s),
  bars:       (s) => SVG(`<path d="M7 5v14M4.5 9H7M7 15h2.5M17 4v15M14.5 13H17M17 8h2.5"/>`, s),
  line:       (s) => SVG(`<path d="M3 16l5-6 4.5 3.5L21 6"/>`, s),
  area:       (s) => SVG(`<path d="M3 16l5-6 4.5 3.5L21 6v13H3z" fill="currentColor" fill-opacity="0.12"/><path d="M3 16l5-6 4.5 3.5L21 6"/>`, s),
  indicators: (s) => SVG(`<path d="M4 18V6M4 18h16M7 14l3.5-4 3 2.5L19 7"/><circle cx="19" cy="7" r="1.2" fill="currentColor"/>`, s),
  overlays:   (s) => SVG(`<path d="M12 4l8 4.5-8 4.5-8-4.5zM4 13l8 4.5 8-4.5M4 17l8 4.5 8-4.5"/>`, s),
  alert:      (s) => SVG(`<circle cx="12" cy="13" r="7"/><path d="M12 9.5V13l2.5 1.5M5 4.5L3 6.5M19 4.5l2 2"/>`, s),
  replay:     (s) => SVG(`<path d="M11 6l-6 6 6 6V6zM19 6l-6 6 6 6V6z"/>`, s),
  undo:       (s) => SVG(`<path d="M9 7L4 12l5 5"/><path d="M4 12h10a5 5 0 0 1 0 10h-2"/>`, s),
  redo:       (s) => SVG(`<path d="M15 7l5 5-5 5"/><path d="M20 12H10a5 5 0 0 0 0 10h2"/>`, s),
  layout:     (s) => SVG(`<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M12 4.5v15"/>`, s),
  settings:   (s) => SVG(`<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.2a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.2a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3h.1a1.6 1.6 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.2a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8v.1a1.6 1.6 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.2a1.6 1.6 0 0 0-1.4 1z"/>`, s),
  fullscreen: (s) => SVG(`<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>`, s),
  camera:     (s) => SVG(`<path d="M4 8.5h3l1.5-2h7l1.5 2h3a1.5 1.5 0 0 1 1.5 1.5v8.5A1.5 1.5 0 0 1 20 20H4a1.5 1.5 0 0 1-1.5-1.5V10A1.5 1.5 0 0 1 4 8.5z"/><circle cx="12" cy="14" r="3.2"/>`, s),

  // Left Drawing Rail
  crosshair:  (s) => SVG(`<path d="M12 3v6M12 15v6M3 12h6M15 12h6"/><circle cx="12" cy="12" r="1.2" fill="currentColor"/>`, s),
  trendline:  (s) => SVG(`<path d="M5.5 18.5l13-13"/><circle cx="5" cy="19" r="1.7"/><circle cx="19" cy="5" r="1.7"/>`, s),
  hline:      (s) => SVG(`<path d="M3 12h7.2M13.8 12H21"/><circle cx="12" cy="12" r="1.7"/>`, s),
  vline:      (s) => SVG(`<path d="M12 3v7.2M12 13.8V21"/><circle cx="12" cy="12" r="1.7"/>`, s),
  channel:    (s) => SVG(`<path d="M4 14l11-9M9 19l11-9"/><circle cx="9.5" cy="9.5" r="1.5"/><circle cx="14.5" cy="14.5" r="1.5"/>`, s),
  fib:        (s) => SVG(`<path d="M4 6h16M4 10h16M4 14h16M4 18h16"/><circle cx="7" cy="6" r="1.4" fill="currentColor"/><circle cx="17" cy="18" r="1.4" fill="currentColor"/>`, s),
  rect:       (s) => SVG(`<rect x="4.5" y="6.5" width="15" height="11" rx="1"/><circle cx="4.5" cy="6.5" r="1.3" fill="currentColor"/><circle cx="19.5" cy="17.5" r="1.3" fill="currentColor"/>`, s),
  brush:      (s) => SVG(`<path d="M18.5 3.5l2 2-9.5 9.5-3.5 1 1-3.5 10-9z"/><path d="M4 20c1.5 0 3-.5 3.5-2"/>`, s),
  text:       (s) => SVG(`<path d="M5 6h14M12 6v13M9 19h6"/>`, s),
  longPos:    (s) => SVG(`<rect x="4" y="4.5" width="16" height="7" fill="currentColor" fill-opacity="0.14"/><rect x="4" y="11.5" width="16" height="8" fill="none"/><path d="M4 11.5h16"/>`, s),
  shortPos:   (s) => SVG(`<rect x="4" y="4.5" width="16" height="8" fill="none"/><rect x="4" y="12.5" width="16" height="7" fill="currentColor" fill-opacity="0.14"/><path d="M4 12.5h16"/>`, s),
  measure:    (s) => SVG(`<path d="M4.5 15.5l11-11 4 4-11 11-4-4zM9 11l1.5 1.5M12 8l1.5 1.5M6 14l1.5 1.5"/>`, s),
  zoomIn:     (s) => SVG(`<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4 4M11 8.5v5M8.5 11h5"/>`, s),
  magnet:     (s) => SVG(`<path d="M6 5v7a6 6 0 0 0 12 0V5h-3.5v7a2.5 2.5 0 0 1-5 0V5H6zM6 8.5h3.5M14.5 8.5H18"/>`, s),
  stayDraw:   (s) => SVG(`<path d="M15 4l3 3-9.5 9.5H5.5v-3L15 4z"/><rect x="14.5" y="14.5" width="6" height="5" rx="1"/><path d="M16 14.5V13a1.5 1.5 0 0 1 3 0v1.5"/>`, s),
  lock:       (s) => SVG(`<rect x="5.5" y="11" width="13" height="9" rx="1.5"/><path d="M8.5 11V8a3.5 3.5 0 0 1 7 0v3"/>`, s),
  eye:        (s) => SVG(`<path d="M2.5 12S6 6.5 12 6.5 21.5 12 21.5 12 18 17.5 12 17.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.5"/>`, s),
  eyeOff:     (s) => SVG(`<path d="M3 3l18 18M10.6 10.6a2.5 2.5 0 0 0 3.4 3.4M6.5 6.8C4.2 8.4 2.5 12 2.5 12s3.5 5.5 9.5 5.5c1.8 0 3.4-.5 4.8-1.2M9.5 6.8c.8-.2 1.6-.3 2.5-.3 6 0 9.5 5.5 9.5 5.5s-1.2 1.9-3.2 3.4"/>`, s),
  trash:      (s) => SVG(`<path d="M4.5 7h15M9.5 7V4.5h5V7M7 7l1 13h8l1-13M10 11v5M14 11v5"/>`, s),

  // Right Dock
  watchlist:  (s) => SVG(`<rect x="4" y="4" width="16" height="16" rx="1.5"/><path d="M8 9h8M8 13h8M8 17h5"/>`, s),
  objectTree: (s) => SVG(`<path d="M12 3.5L20 8l-8 4.5L4 8l8-4.5zM4 12.5L12 17l8-4.5M4 16.5L12 21l8-4.5"/>`, s),
  orderTicket:(s) => SVG(`<path d="M13 3L5 14h6l-1 7 9-11h-6l0-7z"/>`, s),
  positions:  (s) => SVG(`<path d="M4 18h16M6 14v-3M10 14V8M14 14v-5M18 14V6"/>`, s),
  calendar:   (s) => SVG(`<rect x="4" y="5.5" width="16" height="14.5" rx="1.5"/><path d="M4 10h16M8.5 3.5v3M15.5 3.5v3"/>`, s),
  chevron:    (s) => SVG(`<path d="M7 10l5 5 5-5"/>`, s),

  // ---- AlgoHub extensions (same stroke discipline): the extra glyphs the terminal needs ----
  cursor:     (s) => SVG(`<path d="M5 4l6.5 15 2-6.5L20 10.5 5 4z"/>`, s),
  hollow:     (s) => SVG(`<path d="M8 4v3M8 15v5M6.5 7h3v8h-3zM16 5v4M16 16v4M14.5 9h3v7h-3z"/>`, s),
  heikin:     (s) => SVG(`<path d="M8 4v3M8 15v5M6.5 8.5L9.5 6.5v6l-3 2zM14.5 6.5l3 2-3 2-3-2zM15 12l2.5 2-2.5 2-2.5-2z"/>`, s),
  ray:        (s) => SVG(`<path d="M4.5 18.5L18 5"/><path d="M14 5h4.5v4.5"/><circle cx="5" cy="19" r="1.6"/>`, s),
  extline:    (s) => SVG(`<path d="M4.5 19.5L19.5 4.5"/><path d="M5.5 5.5L4 4v3M18.5 18.5L20 20v-3"/><circle cx="12" cy="12" r="1.6"/>`, s),
  star:       (s) => SVG(`<path d="M12 3.5l2.6 5.4 5.9.8-4.3 4.2 1 5.8L12 17l-5.2 2.7 1-5.8-4.3-4.2 5.9-.8z" fill="currentColor" fill-opacity=".25"/>`, s),
  starO:      (s) => SVG(`<path d="M12 3.5l2.6 5.4 5.9.8-4.3 4.2 1 5.8L12 17l-5.2 2.7 1-5.8-4.3-4.2 5.9-.8z"/>`, s),
  close:      (s) => SVG(`<path d="M6 6l12 12M18 6L6 18"/>`, s),
  save:       (s) => SVG(`<path d="M5 5h11l3 3v11a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V5z"/><path d="M8.5 5v4h6V5M8 19v-5h8v5"/>`, s),
  clock:      (s) => SVG(`<circle cx="12" cy="12" r="8"/><path d="M12 7.5V12l3 2"/>`, s),
  gotoDate:   (s) => SVG(`<rect x="4" y="5.5" width="16" height="14.5" rx="1.5"/><path d="M4 10h16M8.5 3.5v3M15.5 3.5v3M12 12.5v4M10 14.5h4"/>`, s),
  bolt:       (s) => SVG(`<path d="M13 3L5 14h6l-1 7 9-11h-6l0-7z"/>`, s),
  zoomOut:    (s) => SVG(`<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4 4M8.5 11h5"/>`, s),
  compare:    (s) => SVG(`<path d="M3 17l5-6 4 3 6-7"/><path d="M3 21h18" stroke-opacity=".45"/><path d="M13 7h5v5"/>`, s),
  chevronUp:  (s) => SVG(`<path d="M7 14l5-5 5 5"/>`, s),
  expandH:    (s) => SVG(`<path d="M9 7l-5 5 5 5M15 7l5 5-5 5"/>`, s),
  palette:    (s) => SVG(`<circle cx="9" cy="9" r="1.3" fill="currentColor"/><circle cx="14.5" cy="8" r="1.3" fill="currentColor"/><circle cx="16" cy="12.5" r="1.3" fill="currentColor"/><path d="M12 3.5a8.5 8.5 0 1 0 0 17c1.4 0 2-.9 2-1.8 0-1.6-1.7-1.9-1.7-3.2 0-1 .8-1.8 2.1-1.8h2.1c2 0 4-1.6 4-4.2C20.5 6 16.7 3.5 12 3.5z"/>`, s),

  // ---- App Sidebar navigation (12 tabs + account + collapse affordances). Same 1.5px stroke discipline ----
  navCc:         (s) => SVG(`<circle cx="12" cy="12" r="8.5"/><path d="M12 12l3.5-3.5"/><path d="M12 5.5v2M12 16.5v2M5.5 12h2M16.5 12h2"/>`, s),
  navStrategies: (s) => SVG(`<path d="M12 3.5l8.5 4.5-8.5 4.5L3.5 8 12 3.5z"/><path d="M3.5 12.5L12 17l8.5-4.5M3.5 16.5L12 21l8.5-4.5"/>`, s),
  navBuilder:    (s) => SVG(`<rect x="3.5" y="3.5" width="7" height="7" rx="1.2"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.2"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.2"/><path d="M17 14v6M14 17h6"/>`, s),
  navChart:      (s) => SVG(`<path d="M8 4v3M8 15v5M6 7h4v8H6zM16 5v4M16 16v4M14 9h4v7h-4z"/>`, s),
  navResearch:   (s) => SVG(`<path d="M9.5 3.5h5M10.5 3.5v5L5.5 17a2.4 2.4 0 0 0 2.2 3.5h8.6a2.4 2.4 0 0 0 2.2-3.5l-5-8.5v-5"/><path d="M7.5 13.5h9"/>`, s),
  navDeploy:     (s) => SVG(`<path d="M12 15.5c5.5-3 7-7.5 7-11.5-4 0-8.5 1.5-11.5 7"/><path d="M12 15.5L8.5 12"/><path d="M9 20.5c.8-2.2 1.8-3.2 3.5-4M3.5 15c2.2-.8 3.2-1.8 4-3.5"/><circle cx="14.5" cy="9.5" r="1.6"/>`, s),
  navOrders:     (s) => SVG(`<path d="M6 3.5h12a1 1 0 0 1 1 1V20l-2.5-1.5L14 20l-2-1.5L10 20l-2.5-1.5L5 20V4.5a1 1 0 0 1 1-1z"/><path d="M9 8h6M9 11.5h6M9 15h3.5"/>`, s),
  navPortfolio:  (s) => SVG(`<path d="M12 3.5a8.5 8.5 0 1 0 8.5 8.5H12V3.5z"/><path d="M15.5 3.9a8.5 8.5 0 0 1 4.6 4.6h-4.6V3.9z"/>`, s),
  navRisk:       (s) => SVG(`<path d="M12 3l7.5 3v5.5c0 4.7-3.2 8-7.5 9.5-4.3-1.5-7.5-4.8-7.5-9.5V6L12 3z"/><path d="M12 8.5v4M12 15.5h.01"/>`, s),
  navBrokers:    (s) => SVG(`<path d="M12 21.5v-4"/><path d="M8.5 8V3M15.5 8V3"/><path d="M6.5 8h11a1 1 0 0 1 1 1v3a5.5 5.5 0 0 1-5.5 5.5h-2A5.5 5.5 0 0 1 5.5 12V9a1 1 0 0 1 1-1z"/>`, s),
  navAudit:      (s) => SVG(`<path d="M6 3.5h9.5L19.5 7.5V20a.5.5 0 0 1-.5.5H6a.5.5 0 0 1-.5-.5v-16a.5.5 0 0 1 .5-.5z"/><path d="M15 3.5V8h4.5"/><path d="M9 12l2 2 4-4"/>`, s),
  navAlerts:     (s) => SVG(`<path d="M6.5 9a5.5 5.5 0 0 1 11 0c0 6 2.5 7.5 2.5 7.5H4S6.5 15 6.5 9z"/><path d="M10.3 20a1.9 1.9 0 0 0 3.4 0"/>`, s),
  navAccount:    (s) => SVG(`<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="10" r="2.8"/><path d="M5.8 18.3c1-2.7 3.3-4.3 6.2-4.3s5.2 1.6 6.2 4.3"/>`, s),
  navCollapse:   (s) => SVG(`<path d="M11 7l-5 5 5 5M17 7l-5 5 5 5"/>`, s),
  navExpand:     (s) => SVG(`<path d="M7 7l5 5-5 5M13 7l5 5-5 5"/>`, s),
  navMenu:       (s) => SVG(`<path d="M4 6.5h16M4 12h16M4 17.5h16"/>`, s),
};

// classic-script bridge: the app loads non-module bundles, so expose globally too
window.CHART_ICONS = CHART_ICONS;
// classic scripts (app.js) may have rendered the nav before this module executed — let them repaint with icons
document.dispatchEvent(new CustomEvent('ah-icons-ready'));
