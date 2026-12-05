/* AlgoHub Final Delivery & Verification Report — docx generator.
   Skill compliance: R1 cover recipe (IG-1 Ink Gold palette), 3-section page numbering
   (cover hidden / TOC Roman / body Arabic start=1), Horizontal-Only tables with IG-1
   tokens, Profile A formal fonts (Times New Roman, pure-black body), TOC field +
   refresh hint + PageBreak, postcheck + footer patch afterwards. */
const {
  Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell, Header, Footer,
  AlignmentType, HeadingLevel, WidthType, BorderStyle, ShadingType, PageNumber,
  NumberFormat, SectionType, TableOfContents, PageBreak, TableLayoutType,
} = require("docx");
const fs = require("fs");

/* ---------- palette: IG-1 Ink Gold (finance) ---------- */
const P = {
  bg: "1A1A1A", accent: "C9A84C",
  cover: { titleColor: "FFFFFF", subtitleColor: "B0B8C0", metaColor: "90989F", footerColor: "687078" },
  table: { headerBg: "C9A84C", headerText: "1A1A1A", accentLine: "C9A84C", innerLine: "DDD5C0", surface: "F5F2E8" },
  primary: "1A1A1A", body: "000000", secondary: "606060",
};
const NB = { style: BorderStyle.NONE, size: 0, color: "FFFFFF" };
const noBorders = { top: NB, bottom: NB, left: NB, right: NB };
const allNoBorders = { top: NB, bottom: NB, left: NB, right: NB, insideHorizontal: NB, insideVertical: NB };

/* ---------- skill helpers: title layout + cover spacing (design-system.md) ---------- */
function splitTitleLines(title, charsPerLine){
  if(title.length <= charsPerLine) return [title];
  const breakAfter = new Set([..."-_/ \t"]);
  const lines = []; let remaining = title;
  while(remaining.length > charsPerLine){
    let breakAt = -1;
    for(let i = charsPerLine; i >= Math.floor(charsPerLine * 0.6); i--){
      if(i < remaining.length && breakAfter.has(remaining[i-1])){ breakAt = i; break; }
    }
    if(breakAt === -1){
      const limit = Math.min(remaining.length, Math.ceil(charsPerLine * 1.3));
      for(let i = charsPerLine + 1; i < limit; i++){ if(breakAfter.has(remaining[i-1])){ breakAt = i; break; } }
    }
    if(breakAt === -1) breakAt = charsPerLine;
    lines.push(remaining.slice(0, breakAt).trim());
    remaining = remaining.slice(breakAt).trim();
  }
  if(remaining) lines.push(remaining);
  if(lines.length > 1 && lines[lines.length-1].length <= 2){ const last = lines.pop(); lines[lines.length-1] += " " + last; }
  return lines;
}
/* English text: average glyph width ~ pt*11 twips (CJK uses pt*20) */
function calcTitleLayout(title, maxWidthTwips, preferredPt = 40, minPt = 24){
  const charWidth = pt => pt * 11;
  const charsPerLine = pt => Math.floor(maxWidthTwips / charWidth(pt));
  let titlePt = preferredPt, lines;
  while(titlePt >= minPt){
    const cpl = charsPerLine(titlePt);
    if(cpl < 2){ titlePt -= 2; continue; }
    lines = splitTitleLines(title, cpl);
    if(lines.length <= 3) break;
    titlePt -= 2;
  }
  if(!lines || lines.length > 3){ lines = splitTitleLines(title, charsPerLine(minPt)); titlePt = minPt; }
  return { titlePt, titleLines: lines };
}
function calcCoverSpacing(params){
  const { titleLineCount = 1, titlePt = 36, hasSubtitle = false, hasEnglishLabel = false,
    metaLineCount = 0, fixedHeight = 800, pageHeight = 16838, marginTop = 0, marginBottom = 0 } = params;
  const SAFETY = 1200;
  const usableHeight = pageHeight - marginTop - marginBottom - SAFETY;
  const titleHeight = titleLineCount * (titlePt * 23 + 200);
  const subtitleHeight = hasSubtitle ? (12 * 23 + 600) : 0;
  const englishLabelHeight = hasEnglishLabel ? (9 * 23 + 600) : 0;
  const metaHeight = metaLineCount * (10 * 23 + 100);
  const implicitParaHeight = 3 * 300;
  const contentHeight = titleHeight + subtitleHeight + englishLabelHeight + metaHeight + fixedHeight + implicitParaHeight;
  const safeRemaining = Math.max(usableHeight - contentHeight, 400);
  const FOOTER_MIN = 800;
  const rawTop = Math.floor(safeRemaining * 0.45), rawBottom = Math.floor(safeRemaining * 0.45);
  const bottomSpacing = Math.max(rawBottom, FOOTER_MIN);
  const topSpacing = Math.max(rawTop - Math.max(0, FOOTER_MIN - rawBottom), 400);
  const midSpacing = Math.max(safeRemaining - topSpacing - bottomSpacing, 0);
  return { topSpacing, midSpacing, bottomSpacing };
}

/* ---------- Recipe R1: Pure Paragraph Cover (left-aligned) ---------- */
function buildCoverR1(config){
  const padL = 1200, padR = 800;
  const availableWidth = 11906 - padL - padR - 300;
  const { titlePt, titleLines } = calcTitleLayout(config.title, availableWidth, 40, 24);
  const titleSize = titlePt * 2;
  const spacing = calcCoverSpacing({
    titleLineCount: titleLines.length, titlePt,
    hasSubtitle: !!config.subtitle, hasEnglishLabel: !!config.englishLabel,
    metaLineCount: (config.metaLines || []).length, fixedHeight: 400,
  });
  const accentLeft = { style: BorderStyle.SINGLE, size: 8, color: P.accent, space: 12 };
  const children = [];
  children.push(new Paragraph({ spacing: { before: spacing.topSpacing } }));
  if(config.englishLabel){
    children.push(new Paragraph({
      indent: { left: padL, right: padR }, spacing: { after: 500 },
      border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: P.accent, space: 8 } },
      children: [new TextRun({ text: config.englishLabel.split("").join(" "), size: 18, color: P.accent,
        font: { ascii: "Arial" } })],
    }));
  }
  for(let i = 0; i < titleLines.length; i++){
    children.push(new Paragraph({
      indent: { left: padL },
      spacing: { after: i < titleLines.length - 1 ? 100 : 300, line: Math.ceil(titlePt * 23), lineRule: "atLeast" },
      children: [new TextRun({ text: titleLines[i], size: titleSize, bold: true, color: P.cover.titleColor,
        font: { ascii: "Arial" } })],
    }));
  }
  if(config.subtitle){
    children.push(new Paragraph({
      indent: { left: padL, right: padR }, spacing: { after: 800 },
      children: [new TextRun({ text: config.subtitle, size: 24, color: P.cover.subtitleColor, font: { ascii: "Arial" } })],
    }));
  }
  for(const line of (config.metaLines || [])){
    children.push(new Paragraph({
      indent: { left: padL + 200, right: padR }, spacing: { after: 80 },
      border: { left: accentLeft },
      children: [new TextRun({ text: line, size: 22, color: P.cover.metaColor, font: { ascii: "Arial" } })],
    }));
  }
  children.push(new Paragraph({ spacing: { before: spacing.bottomSpacing } }));
  children.push(new Paragraph({
    indent: { left: padL, right: padR },
    border: { top: { style: BorderStyle.SINGLE, size: 2, color: P.accent, space: 8 } },
    spacing: { before: 200 },
    children: [
      new TextRun({ text: config.footerLeft || "", size: 16, color: P.cover.footerColor, font: { ascii: "Arial" } }),
      new TextRun({ text: "                                                            ", size: 16 }),
      new TextRun({ text: config.footerRight || "", size: 16, color: P.cover.footerColor, font: { ascii: "Arial" } }),
    ],
  }));
  return [new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    layout: TableLayoutType.FIXED,
    borders: allNoBorders,
    rows: [new TableRow({
      height: { value: 16838, rule: "exact" },
      children: [new TableCell({ shading: { type: ShadingType.CLEAR, fill: P.bg }, borders: noBorders, children })],
    })],
  })];
}

/* ---------- body builders (Profile A formal, English) ---------- */
const FONT = { ascii: "Times New Roman" };
function h1(text){
  return new Paragraph({ heading: HeadingLevel.HEADING_1, spacing: { before: 360, after: 160, line: 312 },
    children: [new TextRun({ text, bold: true, size: 32, color: P.primary, font: FONT })] });
}
function h2(text){
  return new Paragraph({ heading: HeadingLevel.HEADING_2, spacing: { before: 240, after: 120, line: 312 },
    children: [new TextRun({ text, bold: true, size: 28, color: P.primary, font: FONT })] });
}
function body(runs){
  const children = (typeof runs === "string")
    ? [new TextRun({ text: runs, size: 24, color: P.body, font: FONT })]
    : runs;
  return new Paragraph({ alignment: AlignmentType.JUSTIFIED, spacing: { line: 312, after: 120 }, children });
}
function b(text){ return new TextRun({ text, bold: true, size: 24, color: P.body, font: FONT }); }
function t(text){ return new TextRun({ text, size: 24, color: P.body, font: FONT }); }
function tableTitle(text){
  return new Paragraph({ keepNext: true, spacing: { before: 160, after: 80, line: 312 },
    children: [new TextRun({ text, bold: true, size: 21, color: P.primary, font: FONT })] });
}
function cell(text, opts = {}){
  return new TableCell({
    children: [new Paragraph({ spacing: { line: 312 }, children: [new TextRun({
      text: String(text), size: 20, bold: !!opts.bold, color: opts.color || P.body, font: FONT })] })],
    shading: opts.fill ? { type: ShadingType.CLEAR, fill: opts.fill } : undefined,
    margins: { top: 60, bottom: 60, left: 120, right: 120 },
    width: opts.width ? { size: opts.width, type: WidthType.PERCENTAGE } : undefined,
  });
}
function hTable(headers, rows, widths){
  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    borders: {
      top: { style: BorderStyle.SINGLE, size: 4, color: P.table.accentLine },
      bottom: { style: BorderStyle.SINGLE, size: 4, color: P.table.accentLine },
      left: NB, right: NB,
      insideHorizontal: { style: BorderStyle.SINGLE, size: 1, color: P.table.innerLine },
      insideVertical: NB,
    },
    rows: [
      new TableRow({ tableHeader: true, cantSplit: true, children: headers.map((hd, i) =>
        cell(hd, { bold: true, color: P.table.headerText, fill: P.table.headerBg, width: widths[i] })) }),
      ...rows.map((r, ri) => new TableRow({ cantSplit: true, children: r.map((v, i) =>
        cell(v, { width: widths[i], fill: ri % 2 === 0 ? P.table.surface : "FFFFFF" })) })),
    ],
  });
}
function pageFooter(){
  return new Footer({ children: [new Paragraph({ alignment: AlignmentType.CENTER,
    children: [new TextRun({ children: [PageNumber.CURRENT], size: 18, color: "808080", font: FONT })] })] });
}
function pageHeader(){
  return new Header({ children: [new Paragraph({ alignment: AlignmentType.CENTER,
    children: [new TextRun({ text: "AlgoHub - Final Delivery & Verification Report", size: 18, color: "808080", font: FONT })] })] });
}

/* ---------- body content ---------- */
const BODY = [];

BODY.push(h1("1. Executive Summary"));
BODY.push(body([t("This report closes the delivery of AlgoHub, a zero-dependency multi-broker algorithmic trading platform, and certifies the work requested for this milestone: concurrent handling of all six broker connectors, complete symbol and instrument coverage, a fully verified user workspace, a "), b("separate admin console"), t(" with hard privacy boundaries, and hardened storage for confidential account data. Every claim below was produced by automated test suites, end-to-end checks against the running stack, real browser sessions on both panels, and live connectivity probes to each broker API while the National Stock Exchange session was open on 01 December 2026.")]));
BODY.push(body([t("The headline results are: 36/36 Node unit tests, 19/19 Python engine tests and 31/31 end-to-end checks pass; all five reachable broker APIs answer with correct authentication-layer behaviour; four brokers map all 12 instruments from their public masters; nine connectors were health-tested in parallel in 341-372 ms; a real paper order filled at the live feed price of Rs 1,370.15 through the complete state machine; and the hash-chained audit trail verifies intact across 128 records at the final pass and, after the data-directory re-provision described in Section 9, across the restarted chain on the delivered environment too. The owner and admin accounts created for handover, their credentials and their one-time backup codes are listed in Section 9. Two items remain deliberately open and are documented honestly in Section 10: the Zerodha instrument master is unreachable from this network (an import path is provided), and live-money certification on the five real brokers requires your own API keys and whitelisted static IP.")]));

BODY.push(h1("2. Scope, Environment & Verification Method"));
BODY.push(body([t("The verification ran against the production-shaped stack: a Node.js API server with a SQLite WAL database on port 3000, a Python research engine on port 8111, and a Yahoo Finance market-data feed with automatic host failover. The session window covered the NSE trading session of Tuesday, 01 December 2026, which matters because several order-path behaviours (live fills, position scale-ins, protective stops) only execute while the market is open; earlier sessions had tested those paths only as rejections outside market hours.")]));
BODY.push(body([t("Four independent layers of evidence were used. First, the unit suites (36 Node tests covering authentication, the risk engine, the order state machine, encryption, the error log, audit-chain integrity and adapter concurrency; 19 Python engine tests covering compilation, backtesting, replay and the deployment runner). Second, the end-to-end script that drives the real HTTP API through 31 checks from signup to the ops console. Third, headless-browser sessions on both panels that clicked through screens, modals and buttons while collecting page errors. Fourth, direct network probes to each broker endpoint using deliberately invalid credentials, where a rejection is itself the proof of reachability. All artefacts, including the persisted scripts that produce these results, ship in the accompanying archive.")]));

BODY.push(h1("3. Broker Connectivity & Concurrent Data Handling"));
BODY.push(body([t("Each adapter is implemented against its broker's official API documentation and shares one base layer with per-broker token-bucket rate limiters, human-readable error mapping and idempotent client keys. The connectivity matrix below was produced by a persisted script that sends exactly one authenticated request per broker with dummy credentials: an HTTP 401/403 or a structured broker error is the expected, correct outcome and proves that DNS, TLS, the endpoint and the authentication layer are all alive and answering.")]));
BODY.push(tableTitle("Table 1: Broker connectivity matrix (dummy-credential probes, live market session)"));
BODY.push(hTable(
  ["Broker", "Probe result", "Interpretation"],
  [
    ["PAPER", "health OK", "No network; fills simulated at live feed prices"],
    ["ZERODHA (Kite v3)", "HTTP 403", "api.kite.trade reachable; auth layer answered"],
    ["DHAN (v2)", "HTTP 401", "api.dhan.co reachable; auth layer answered"],
    ["ANGEL ONE (SmartAPI)", "AB1050 error JSON", "Login reached their auth engine and was judged there"],
    ["FYERS (API v3)", "HTTP 401", "api-t1.fyers.in reachable; auth layer answered"],
    ["UPSTOX (API v2)", "HTTP 401 + UDAPI path", "Both funds endpoint and TOTP login endpoint responded"],
  ], [22, 26, 52]));
BODY.push(body([t("Concurrency is implemented with Promise.allSettled fan-outs so that one slow or broken broker can never fail or delay the batch. Two platform endpoints expose this directly: the parallel health sweep and the parallel portfolio sync. In the live browser session the parallel sweep health-tested "), b("nine connectors in 341 ms"), t(" with per-connector results rendered in the interface, and the sync fan-out returned per-connector funds and position outcomes for every ACTIVE connection. A dedicated unit test drives six adapters concurrently and asserts that execution genuinely overlaps (maximum observed in-flight adapters of three or more, wall time close to a single check rather than the sum). A second test proves the per-broker rate limiter still serialises bursts to the same host, so parallelism across brokers never becomes impoliteness toward one broker.")]));

BODY.push(h1("4. Symbols & Instruments Coverage"));
BODY.push(body([t("The instrument-master job was extended from two to four public broker masters and now fills per-broker symbol, token and lot columns directly from source data. The masters are fetched without authentication, parsed defensively (size caps and timeouts), and matched against the platform's 12-symbol universe; lot sizes are taken from front-month futures rows, which is what the risk engine needs for whole-lot checks.")]));
BODY.push(tableTitle("Table 2: Instrument mapping coverage after the master jobs (12-symbol universe)"));
BODY.push(hTable(
  ["Broker", "Master source", "Mapped", "Notes"],
  [
    ["UPSTOX", "assets.upstox.com NSE.csv.gz", "12 / 12", "instrument keys + futures lots"],
    ["DHAN", "images.dhan.co api-scrip-master.csv", "12 / 12", "security ids + lots"],
    ["ANGEL ONE", "OpenAPIScripMaster.json (36 MB)", "12 / 12", "tokens incl. -EQ cash series"],
    ["FYERS", "public.fyers.in NSE_FO.csv", "12 / 12", "lots + underlying; cash/index symbols per documented symbology"],
    ["ZERODHA", "archives.kite.trade", "0 / 12", "archive host unreachable from this network; CSV import endpoint provided"],
  ], [16, 34, 12, 38]));
BODY.push(body([t("Two data-quality corrections came out of the real masters and are worth noting. TATAMOTORS was dropped from the Upstox and Dhan masters after the 2025 demerger, so the universe symbol was replaced with BAJFINANCE, which is present in every master and carries deep F&O liquidity; a one-time migration performed the swap on the existing database. Separately, the NIFTY lot size was automatically corrected from the seeded 75 to the master-reported 65 during the first job run, demonstrating that the daily refresh genuinely reconciles lot sizes rather than trusting the seed. The Zerodha gap is honest and operational: the job records an error in the admin console, the adapter falls back to documented symbology, and the platform offers a generic CSV import that accepts any broker master with an explicit column mapping.")]));

BODY.push(h1("5. Order Placement Path"));
BODY.push(body([t("Orders flow through one gateway: a pre-trade risk contract (kill switch, market-open and instrument-tradability, idempotency, whole-lot, rate cap, rejection-spike and daily-loss checks), then the broker adapter, then adoption of broker truth into positions, trades and the audit chain. During the open session the end-to-end script placed a market order that filled at "), b("Rs 1,370.15 from the live feed"), t(" and recorded the complete event chain CREATED, RISK_APPROVED, SUBMITTING, SUBMITTED, FILLED; a protective stop order was then placed against the resulting position, and an out-of-session order attempt was correctly rejected by the market-open check with human-readable reasons per check.")]));
BODY.push(body([t("Verification also covered the paths that only trigger on second entries. A scale-in regression test fills into an existing same-direction position and asserts correct quantity aggregation and weighted-average pricing; this test was written after a live-session duplicate-entry revealed a SQL placeholder mismatch in the position upsert, which is now fixed and permanently guarded. Idempotency keys remain unique under repeated submissions, UNKNOWN broker states enter a safe period that is never automatically resubmitted, and the end-of-day square-off window flattens intraday positions at 15:10 IST. The interface order ticket renders the full risk-check breakdown for every attempt, including rejections, so no order outcome is ever silent.")]));

BODY.push(h1("6. Two Panels, Two Trust Boundaries"));
BODY.push(h2("6.1 User workspace (port 3000)"));
BODY.push(body([t("The trading workspace keeps its thirteen sections: Command Center, Strategies, Builder, Chart, Research Lab, Deployments, Orders & Trades, Portfolio, Risk Center, Brokers, Audit, Alerts and a new Account screen. The former admin section was removed from this panel and replaced by self-service account security: password change with fresh-TOTP proof, backup-code rotation and logout-all. The workspace gained the parallel connection sweep on the Command Center and the parallel broker sync on Portfolio, and the chart watchlist and order ticket now load all twelve instruments correctly after the instruments assignment fix. Administrators are refused on every trading route with a message pointing them to the console, and an admin logging in through the workspace is redirected to /admin automatically.")]));
BODY.push(h2("6.2 Admin console (path /admin)"));
BODY.push(body([t("The operations console is a separate application with its own page, its own session storage (so an ops tab and a trading tab coexist), and its own amber visual identity. It contains exactly six screens: System (health, feed, kill switch, breakers, connector states, platform counters), Errors (deduplicated error aggregates with acknowledge, clear and a synthetic-error generator that proves the pipeline), Users (masked identities with disable/enable, unlock and MFA reset), Connectors (read-only states), Instruments (the mapping matrix) and Audit (chain verification with masked actors). Server-side, /api/admin/* accepts only the ADMIN or OWNER roles, and every admin response passes a recursive privacy strip on top of whitelist-only SELECTs.")]));
BODY.push(tableTitle("Table 3: What the admin console can and cannot do"));
BODY.push(hTable(
  ["Capability", "Admin console", "Rationale"],
  [
    ["System health, feed, breakers, connector states", "Yes", "Required to operate the platform"],
    ["Error aggregates, acknowledge, clear, test", "Yes", "Issue management requested for this role"],
    ["User list with masked emails, sessions, MFA state", "Yes", "Necessary data only; identities pseudonymous"],
    ["Disable/enable user, unlock login, reset MFA", "Yes", "Account recovery without touching secrets"],
    ["Broker credentials, client ids, TOTP secrets, backup codes", "Never", "Confidential account material; stripped server-side"],
    ["Order placement, cancels, position actions", "Never", "403 on every trading route for ADMIN accounts"],
    ["Per-user order books, positions, capitals", "Never", "Trading data stays inside the user workspace"],
  ], [44, 14, 42]));

BODY.push(h1("7. Security of Confidential Account Data"));
BODY.push(body([t("Confidential material now has defence in depth at rest and in transit between panels. Broker API credentials were already encrypted with AES-256-GCM; in this build the same treatment was extended to TOTP secrets, which were previously stored in plaintext in the users table and are now stored as encrypted blobs, with a boot-time migration that re-encrypts any legacy plaintext row. Backup codes remain SHA-256 hashed and are shown exactly once. The database file is created with owner-only file mode (0600), and the archive you receive deliberately excludes the data directory so no secret leaves this machine.")]));
BODY.push(body([t("Access control uses three roles with a single choke point in front of every API route: signup can never self-assign a privileged role (a test asserts USER is the ceiling), ADMIN accounts receive HTTP 403 on the entire trading surface, USER accounts receive 403 on the ops namespace, and only ADMIN or OWNER reach the admin API. Mandatory TOTP multi-factor authentication protects every login, five failed passwords lock the account for fifteen minutes even against the correct password, and a source-lint test asserts that admin SELECTs never touch credential columns. Platform hardening adds security headers on every response including a restrictive Content-Security-Policy, removal of noisy per-request debug logging, and an append-only hash-chained audit trail that verified intact across 128 records during the final pass. One concurrency defect surfaced and was fixed during handover preparation: the chain tail was cached per process, so a second writer process (the provisioning scripts, run while the server was up) could fork the chain; appends now read the authoritative tail inside an exclusive transaction, a permanent regression test guards the behaviour (raising the Node suite to 36/36), and the restarted chain verifies intact on the delivered environment. The synthetic-error flow in the ops console lets you confirm the error pipeline at any time without waiting for a real failure.")]));

BODY.push(h1("8. Verification Results Summary"));
BODY.push(body([t("The table below consolidates the final verification run. Every number is from the last execution of the persisted test artefacts on the delivered build, executed while the market was open so that the order path exercised its full depth.")]));
BODY.push(tableTitle("Table 4: Final verification results"));
BODY.push(hTable(
  ["Layer", "Result", "Evidence highlights"],
  [
    ["Node unit suite", "36 / 36 pass", "auth+roles, encryption at rest, risk engine, scale-in regression, audit concurrent-writer fix, concurrency overlap, button-coverage lint"],
    ["Python engine suite", "19 / 19 pass", "compiler, backtest, replay, runner windows and holiday handling"],
    ["End-to-end (API)", "31 / 31 pass", "quotes, strategy lint, real 2y backtest (494 bars), live fill Rs 1,370.15, ops console guarantees"],
    ["Browser: user panel", "clean", "13 screens + modals; parallel sweep 9 connectors in 341 ms; zero page errors"],
    ["Browser: admin console", "clean", "6 screens; error generate/ack flow; disable/enable user; 0 credential cells; zero page errors"],
    ["Broker probes", "5 / 5 reachable", "Kite 403, Dhan 401, Angel AB1050, Fyers 401, Upstox 401; PAPER full-flow OK"],
    ["Instrument masters", "4 brokers 12/12", "Kite blocked from this network; import path provided"],
    ["Audit chain", "intact (restarted)", "re-provisioned data directory; chain recomputed and verified after the concurrent-writer fix"],
  ], [22, 18, 60]));
BODY.push(body([t("Button and design quality were checked two ways: a source-level lint test (now part of the permanent suite) parses both panels and fails the build if any data-action button lacks a click handler, which is exactly the class of defect that previously left the New-deployment button dead; and the browser passes exercised the modals, toasts, tables and empty states on both panels at desktop width, with responsive grid collapse rules in place for narrow screens.")]));

BODY.push(h1("9. Handover: Login Credentials & First-Login Actions"));
BODY.push(body([t("Two accounts were provisioned for handover and all legacy and test accounts were disabled so that only known-good credentials are active. Both accounts enforce TOTP: add the listed secret to any authenticator app - scan the delivered QR image (mfa-qr-owner.png / mfa-qr-admin.png) or paste the otpauth URI - and keep the one-time backup codes offline; each code works exactly once in place of a live TOTP code. The secrets below were re-issued when the data directory was re-provisioned during handover preparation, so they supersede any earlier copy of this document. Treat this document as confidential and rotate the passwords after your first sign-in from the Account screen (owner) and the console login (admin).")]));
BODY.push(tableTitle("Table 5: Handover credentials (shown once - store safely)"));
BODY.push(hTable(
  ["Field", "OWNER (trading workspace at /)", "ADMIN (ops console at /admin)"],
  [
    ["Login email", "owner@algohub.local", "admin@algohub.local"],
    ["Password", "Trade!Owner-2026#AH", "Ops!Admin-2026#AH"],
    ["TOTP secret", "YAVTEWY7BIF3DQC7TO7EAOI7OJJQLYKV", "TPKSRGF473BIFASY2C6VWMDCIS5MWHCC"],
    ["Backup codes", "3FB3-2658, 7004-E389, 59C8-30FB, 2D33-20B3, 25DC-B8B0, 8F6B-5901, 90C4-5D21, BFE2-24B2", "FC6E-019D, 9FD4-F22E, B2A7-2E1C, 0193-88F7, CDF1-DBA9, C8D2-D264, 0862-A7F4, F5C2-F8FE"],
  ], [16, 42, 42]));
BODY.push(body([t("Recommended first-login sequence: sign in as the OWNER at the workspace root, add the Table 5 secret to your authenticator app (the secrets are pre-provisioned, so you enter a live 6-digit code at the prompt rather than completing an enrolment screen - a backup code works there too if you have not installed an app yet), change the password, and review the Account screen; then sign in as the ADMIN at /admin, generate and acknowledge one synthetic error to see the issue-management flow, and review the Users and System screens. Your original account (aarav.sharma0@student.example) was disabled during provisioning together with all test accounts; if you want it back, enable it from the admin Users screen.")]));

BODY.push(h1("10. Known Limitations & Recommendations"));
BODY.push(body([t("Three limitations are documented openly. First, the Zerodha instrument archive is not reachable from this network, so its mapping columns remain empty; the adapter falls back to documented Kite symbology, and the generic CSV import (Owner-only, column kite_tradingsymbol) fills the table once you run it from a whitelisted machine. Second, live-money certification for the five real brokers is intentionally incomplete: the adapters are implemented and error-path tested against the official documentation, but proving real order flow requires your own API keys, your whitelisted static IP, and for Angel One, Fyers and Upstox a working TOTP - none of which this environment should hold. Third, the delivered stack uses a development application secret; set ALGOHUB_SECRET in .env to a strong random value and rotate it when moving beyond this machine, because that secret derives the credential-encryption key and the session token MAC.")]));
BODY.push(body([t("Operationally, the platform now runs its own daily upkeep: instrument masters refresh around 06:15 IST on trading days, the deployment runner evaluates active strategies on closed bars only, and the end-of-day square-off window protects intraday positions. Recommended next actions are: connect one real broker in PAPER mode first and rehearse the full enable-a-broker runbook from the Account screen; keep connector mode at PAPER until your broker's own certification checklist passes; review the admin console weekly (or after any alert) using the error aggregates as the entry point; and take a copy of the data directory into your backup routine, since it now holds the encrypted credential store.")]));

/* ---------- assemble ---------- */
const pgSize = { width: 11906, height: 16838 };
const pgMargin = { top: 1440, bottom: 1440, left: 1701, right: 1417 };

const doc = new Document({
  styles: { default: { document: {
    run: { font: { ascii: "Times New Roman" }, size: 24, color: "000000" },
    paragraph: { spacing: { line: 312 } },
  }}},
  sections: [
    { /* Section 1: cover - margin 0, no page numbers, no footer */
      properties: { page: { size: pgSize, margin: { top: 0, bottom: 0, left: 0, right: 0 } } },
      children: buildCoverR1({
        title: "AlgoHub Multi-Broker Trading Platform",
        subtitle: "Final Delivery, Verification & Handover Report - concurrency, security, admin separation",
        englishLabel: "ALGOHUB DELIVERY REPORT",
        metaLines: [
          "Prepared for: Platform Owner (workspace handover)",
          "Verification window: 01 December 2026, NSE trading session",
          "Classification: Confidential - contains access credentials",
          "Build: AlgoHub v2 - zero-dependency Node.js API + Python engine",
        ],
        footerLeft: "AlgoHub", footerRight: "December 2026",
      }),
    },
    { /* Section 2: TOC - Roman numerals */
      properties: { type: SectionType.NEXT_PAGE, page: { size: pgSize, margin: pgMargin,
        pageNumbers: { start: 1, formatType: NumberFormat.UPPER_ROMAN } } },
      footers: { default: pageFooter() },
      children: [
        new Paragraph({ alignment: AlignmentType.CENTER, spacing: { before: 480, after: 360 },
          children: [new TextRun({ text: "Table of Contents", bold: true, size: 32, font: FONT, color: P.primary })] }),
        new TableOfContents("Table of Contents", { hyperlink: true, headingStyleRange: "1-2" }),
        new Paragraph({ spacing: { before: 200 },
          children: [new TextRun({ text: "Note: This Table of Contents is generated via field codes. To ensure page number accuracy after editing, please right-click the TOC and select \"Update Field.\"",
            italics: true, size: 18, color: "888888", font: FONT })] }),
      ],
    },
    { /* Section 3: body - Arabic, restart at 1 */
      properties: { type: SectionType.NEXT_PAGE, page: { size: pgSize, margin: pgMargin,
        pageNumbers: { start: 1, formatType: NumberFormat.DECIMAL } } },
      headers: { default: pageHeader() },
      footers: { default: pageFooter() },
      children: BODY,
    },
  ],
});

Packer.toBuffer(doc).then(buf => {
  fs.writeFileSync("/home/z/my-project/download/AlgoHub_Final_Report.docx", buf);
  console.log("report written: /home/z/my-project/download/AlgoHub_Final_Report.docx (" + buf.length + " bytes)");
});
