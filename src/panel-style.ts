export const panelStyle = `
:root {
  color: var(--orca-foreground, #222);
  background: var(--orca-background, #fafafa);
  font: 12px/1.45 var(--orca-font-sans, system-ui, sans-serif);
  color-scheme: light;
}
:root.dark, :root[data-scheme="dark"] { color-scheme: dark; }
* { box-sizing: border-box; }
body { margin: 0; }
.shell { display: grid; grid-template-columns: 42px minmax(0, 1fr); height: 100dvh; }
nav { padding: 6px 0; border-right: 1px solid var(--orca-border); background: var(--orca-card); }
nav button {
  display: grid; place-items: center; height: 37px; width: 100%; position: relative;
  border: 0; border-radius: 0; color: var(--orca-muted-foreground); background: transparent;
}
nav button[aria-pressed="true"] { background: var(--orca-accent); color: var(--orca-accent-foreground); }
nav button svg { display: block; width: 20px; height: 20px; }
nav button:is([data-tab="anthropic"], [data-tab="antigravity"]) svg { opacity: .75; }
nav button:is([data-tab="anthropic"], [data-tab="antigravity"]):is(:hover, [aria-pressed="true"]) svg { opacity: 1; }
nav button[aria-pressed="true"]::before {
  content: ''; position: absolute; inset: 5px auto 5px 0; width: 2px; border-radius: 2px;
  background: var(--orca-primary);
}
nav hr { border: 0; border-top: 1px solid var(--orca-border); margin: 6px 10px; }
.stage { display: flex; flex-direction: column; min-height: 0; min-width: 0; }
main { flex: 1; padding: 10px; min-width: 0; overflow: auto; }
.status {
  min-height: 34px; flex: none; padding: 4px 8px; border-bottom: 1px solid var(--orca-border);
  display: flex; gap: 6px; align-items: center; justify-content: space-between; flex-wrap: wrap;
}
.endpoint { display: flex; gap: 5px; align-items: center; }
code { font: 11px var(--orca-font-mono, monospace); overflow-wrap: anywhere; }
.dot { width: 6px; height: 6px; border-radius: 50%; background: var(--orca-muted-foreground); flex: none; }
.dot.ok { background: light-dark(#268357, #62ce94); }
.dot.warn { background: light-dark(#c26d18, #f0b475); }
.dot.accent { background: var(--orca-primary); }
.cluster { display: flex; align-items: center; flex-wrap: wrap; gap: 5px; min-width: 0; }
.spread { justify-content: space-between; }
button, input, select { font: inherit; }
button {
  cursor: pointer; min-height: 26px; padding: 2px 7px;
  color: var(--orca-secondary-foreground, var(--orca-foreground));
  background: var(--orca-secondary); border: 1px solid var(--orca-border); border-radius: min(6px, var(--orca-radius, 6px));
}
button:hover:not(:disabled) { color: var(--orca-accent-foreground); background: var(--orca-accent); }
button:disabled { cursor: default; opacity: .48; }
button.primary { color: var(--orca-primary-foreground); background: var(--orca-primary); border-color: transparent; }
button.primary:hover:not(:disabled) { color: var(--orca-primary-foreground); background: color-mix(in srgb, var(--orca-primary) 88%, var(--orca-background)); }
button.danger { color: var(--orca-destructive); }
button.icon { display: inline-grid; place-items: center; min-width: 26px; padding: 2px; }
:focus-visible { outline: 2px solid var(--orca-ring); outline-offset: -2px; }
input, select {
  min-width: 0; width: 100%; padding: 5px 7px; color: inherit;
  background: var(--orca-background); border: 1px solid var(--orca-input); border-radius: 5px;
}
input[type="checkbox"] { margin: 0; width: 13px; height: 13px; accent-color: var(--orca-primary); }
.segment { display: flex; padding: 2px; gap: 2px; border-radius: 6px; background: var(--orca-muted); }
.segment button { flex: 1; border: 1px solid transparent; background: transparent; }
.segment button[aria-pressed="true"] { background: var(--orca-card); border-color: var(--orca-border); }
.scope-bar { display: flex; align-items: center; gap: 5px; min-width: 0; }
.scope-bar .segment { flex: 1; min-width: 0; }
.scope-bar .segment button {
  min-height: 22px; padding: 1px 4px; font-size: 11px; white-space: nowrap;
  display: inline-flex; align-items: center; justify-content: center; gap: 4px; min-width: 0;
}
.scope-gear { position: relative; flex: none; }
.badge-dot { position: absolute; top: 3px; right: 3px; width: 5px; height: 5px; border-radius: 50%; pointer-events: none; }
.badge-dot.ok { background: light-dark(#268357, #62ce94); }
.badge-dot.warn { background: light-dark(#c26d18, #f0b475); }
.badge-dot.accent { background: var(--orca-primary); }
.dialog-section { border-top: 1px solid var(--orca-border); padding-top: 8px; display: grid; gap: 6px; min-width: 0; }
.stack { display: grid; gap: 8px; min-width: 0; }
.card {
  border: 1px solid var(--orca-border); border-radius: min(8px, var(--orca-radius, 8px));
  padding: 8px; display: grid; gap: 6px; min-width: 0; background: var(--orca-card); color: var(--orca-card-foreground);
}
.card.selected { border-color: color-mix(in srgb, var(--orca-primary) 55%, var(--orca-border)); }
.card.disabled { opacity: .62; }
.card-actions { display: flex; align-items: flex-end; justify-content: space-between; gap: 6px; min-width: 0; }
.card-delete { flex: none; margin-left: auto; }
strong { min-width: 0; overflow-wrap: anywhere; }
.muted { color: var(--orca-muted-foreground); overflow-wrap: anywhere; }
.small { font-size: 11px; }
.rank {
  font: 10px var(--orca-font-mono, monospace); border-radius: 4px; padding: 2px 4px; color: var(--orca-accent-foreground);
  background: var(--orca-accent); flex: none;
}
.model-filter {
  color: var(--orca-accent-foreground); background: color-mix(in srgb, var(--orca-accent) 65%, transparent);
  border-radius: 4px; padding: 2px 6px; overflow-wrap: anywhere;
}
.notice { padding: 5px 8px; overflow-wrap: anywhere; }
.version-bar {
  flex: none; padding: 6px 56px 6px 10px; border-top: 1px solid var(--orca-border);
  background: var(--orca-card);
}
.version-bar.has-update {
  background: color-mix(in srgb, var(--orca-accent) 12%, var(--orca-card));
  border-top-color: color-mix(in srgb, var(--orca-accent) 35%, var(--orca-border));
}
.version-row { gap: 6px; }
.version-bar button { min-height: 22px; padding: 1px 7px; font-size: 11px; }
.context-field { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 8em); gap: 5px; align-items: center; }
.context-presets { grid-column: 1 / -1; }
.context-presets button[aria-pressed="true"] { background: var(--orca-accent); color: var(--orca-accent-foreground); }
.error { color: var(--orca-destructive); }
.live { overflow-wrap: anywhere; }
.connected { color: light-dark(#1f7548, #74dca0); }
.config-other { color: light-dark(#8a4b12, #f0b475); }
.bal-ok { color: light-dark(#1f7548, #74dca0); font-variant-numeric: tabular-nums; }
.bal-low { color: var(--orca-destructive); font-weight: 600; font-variant-numeric: tabular-nums; }
.metric-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; }
.metric { padding: 6px; border-radius: 6px; background: color-mix(in srgb, var(--orca-muted) 65%, transparent); min-width: 0; }
.metric-val { font-size: 13px; font-weight: 600; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.ledger-row { border-top: 1px solid var(--orca-border); padding-top: 6px; display: grid; gap: 2px; min-width: 0; }
.ledger-row:first-child { border-top: 0; padding-top: 0; }
.mono { font: 11px var(--orca-font-mono, monospace); font-variant-numeric: tabular-nums; }
.dialog {
  width: calc(100% - 24px); max-width: 380px; max-height: calc(100% - 24px); padding: 12px;
  border: 1px solid var(--orca-border); border-radius: min(9px, var(--orca-radius, 9px));
  color: var(--orca-popover-foreground); background: var(--orca-popover);
}
.dialog::backdrop { background: color-mix(in srgb, var(--orca-foreground) 20%, transparent); }
.dialog label:not(.cluster) { display: grid; gap: 3px; }
.hit-head { display: flex; align-items: baseline; justify-content: space-between; gap: 6px; min-width: 0; }
.hit-title { display: flex; align-items: center; flex-wrap: wrap; gap: 4px; min-width: 0; }
.hit-status { flex: none; white-space: nowrap; }
[hidden] { display: none !important; }
.meter-root {
  display: flex; flex-direction: column; gap: 8px; min-width: 0;
  --mc-codex: light-dark(#0d9488, #2dd4bf);
  --mc-claude: light-dark(#c2410c, #fb923c);
  --mc-agy: light-dark(#2563eb, #60a5fa);
  --mc-proxy: light-dark(#7c3aed, #a78bfa);
  --mc-ok: light-dark(#15803d, #4ade80);
  --mc-warn: light-dark(#b45309, #fbbf24);
  --mc-bad: light-dark(#be123c, #fb7185);
}
.m-bar { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 5px; }
.m-acts { display: flex; align-items: center; gap: 4px; flex: none; }
.m-act { min-width: 24px; width: 24px; min-height: 24px; height: 24px; padding: 0; }
.m-confirm { min-height: 24px; padding: 0 7px; font-size: 11px; font-weight: 600; color: #fff; background: var(--mc-bad); border-color: var(--mc-bad); }
.m-spin svg { animation: mspin .9s linear infinite; }
@keyframes mspin { to { transform: rotate(360deg); } }
.m-seg {
  display: inline-flex; align-items: center; padding: 2px; gap: 1px; border-radius: 7px; max-width: 100%; overflow-x: auto;
  background: color-mix(in srgb, var(--orca-foreground, #888) 7%, transparent);
}
.m-seg button {
  min-height: 20px; padding: 2px 5px; border: 0; border-radius: 5px; background: transparent;
  color: var(--orca-muted-foreground); font-size: 10.5px; font-weight: 500; white-space: nowrap;
}
.m-seg button[aria-pressed="true"] {
  background: var(--orca-background); color: var(--orca-foreground); box-shadow: 0 1px 2px rgba(0,0,0,.08);
}
.m-ses { display: flex; align-items: center; gap: 6px; }
.m-sel { height: 26px; padding: 0 8px; font-size: 11px; background: var(--orca-card); }
.m-filters { display: flex; flex-wrap: wrap; gap: 4px; }
.m-pill {
  display: inline-flex; align-items: center; gap: 4px; min-height: 22px; padding: 2px 8px;
  border-radius: 999px; font-size: 11px; background: transparent; color: var(--orca-muted-foreground);
}
.m-pill[aria-pressed="true"] {
  color: var(--orca-foreground); background: var(--orca-card);
  border-color: color-mix(in srgb, var(--orca-primary) 55%, var(--orca-border));
}
.m-dot { width: 6px; height: 6px; border-radius: 50%; flex: none; background: var(--orca-muted-foreground); }
.m-dot.codex { background: var(--mc-codex); }
.m-dot.claude { background: var(--mc-claude); }
.m-dot.antigravity { background: var(--mc-agy); }
.m-dot.proxy { background: var(--mc-proxy); }
.m-kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(105px, 1fr)); gap: 6px; }
.m-kpi {
  padding: 8px 9px; border-radius: 8px; border: 1px solid var(--orca-border); background: var(--orca-card);
  display: flex; flex-direction: column; gap: 2px; min-width: 0;
}
.m-klbl { display: flex; justify-content: space-between; gap: 4px; font-size: 10.5px; color: var(--orca-muted-foreground); }
.m-kval {
  font: 650 17px/1.15 var(--orca-font-mono, monospace); font-variant-numeric: tabular-nums;
  display: flex; align-items: baseline; gap: 3px; letter-spacing: -0.02em;
}
.m-kunit { font-size: 10px; font-weight: 500; color: var(--orca-muted-foreground); }
.m-ksub { font: 10px var(--orca-font-mono, monospace); font-variant-numeric: tabular-nums; color: var(--orca-muted-foreground); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.m-ok { color: var(--mc-ok); }
.m-warn { color: var(--mc-warn); }
.m-bad { color: var(--mc-bad); }
.m-track { height: 4px; border-radius: 999px; background: color-mix(in srgb, var(--orca-foreground) 10%, transparent); overflow: hidden; margin-top: 3px; }
.m-fill { height: 100%; border-radius: 999px; }
.m-fill.ok { background: var(--mc-ok); }
.m-fill.warn { background: var(--mc-warn); }
.m-fill.bad { background: var(--mc-bad); }
.m-chart { position: relative; padding: 7px 9px 5px; border-radius: 8px; border: 1px solid var(--orca-border); background: var(--orca-card); }
.m-chart-head { display: flex; justify-content: space-between; margin-bottom: 3px; font-size: 10.5px; color: var(--orca-muted-foreground); }
.m-chart-head strong { font: 600 10.5px var(--orca-font-mono, monospace); font-variant-numeric: tabular-nums; color: var(--orca-foreground); }
.m-svg { display: block; width: 100%; height: 60px; overflow: visible; }
.m-tip {
  position: absolute; top: 5px; right: 9px; padding: 1px 5px; border-radius: 4px; pointer-events: none; opacity: 0;
  font: 10px var(--orca-font-mono, monospace); font-variant-numeric: tabular-nums;
  background: var(--orca-background); border: 1px solid var(--orca-border); transition: opacity .12s ease;
}
.m-tip.show { opacity: 1; }
.m-tw { border-radius: 8px; border: 1px solid var(--orca-border); background: var(--orca-card); overflow-x: auto; }
.m-t { width: 100%; table-layout: fixed; border-collapse: collapse; font-size: 11px; }
.m-t th { text-align: left; font-weight: 500; font-size: 10px; color: var(--orca-muted-foreground); padding: 5px 4px; border-bottom: 1px solid var(--orca-border); white-space: nowrap; }
.m-t td { padding: 5px 4px; border-bottom: 1px solid color-mix(in srgb, var(--orca-border) 65%, transparent); vertical-align: middle; }
.m-t tr:last-child td { border-bottom: 0; }
.m-t th:first-child, .m-t td:first-child { padding-left: 7px; }
.m-t th:last-child, .m-t td:last-child { padding-right: 7px; }
.m-t th.num, .m-t td.num { text-align: right; font: 10.5px var(--orca-font-mono, monospace); font-variant-numeric: tabular-nums; white-space: nowrap; }
.m-t.m-models th:nth-child(2), .m-t.m-models td:nth-child(2) { width: 42px; }
.m-t.m-models th:nth-child(3), .m-t.m-models td:nth-child(3) { width: 48px; }
.m-t.m-models th:nth-child(4), .m-t.m-models td:nth-child(4) { width: 48px; }
.m-t.m-models th:nth-child(5), .m-t.m-models td:nth-child(5) { width: 38px; }
.m-t.m-recent th:nth-child(1), .m-t.m-recent td:nth-child(1) { width: 54px; font-size: 10px; white-space: nowrap; }
.m-t.m-recent th:nth-child(3), .m-t.m-recent td:nth-child(3) { width: 46px; }
.m-t.m-recent th:nth-child(4), .m-t.m-recent td:nth-child(4) { width: 46px; }
.m-t.m-recent th:nth-child(5), .m-t.m-recent td:nth-child(5) { width: 40px; }
.m-t.m-daily th:nth-child(1), .m-t.m-daily td:nth-child(1) { width: 52px; }
.m-t.m-daily th:nth-child(2), .m-t.m-daily td:nth-child(2) { width: 48px; }
.m-t.m-daily th:nth-child(3), .m-t.m-daily td:nth-child(3) { width: 52px; }
.m-t.m-daily th:nth-child(4), .m-t.m-daily td:nth-child(4) { width: 54px; }
.m-t.m-daily th:nth-child(5), .m-t.m-daily td:nth-child(5) { width: 42px; }
.m-mcell { display: flex; align-items: center; gap: 5px; min-width: 0; }
.m-mname { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
.m-mbar { display: flex; flex-direction: column; align-items: flex-end; gap: 2px; }
.m-mtrack { width: 34px; height: 3px; border-radius: 999px; background: color-mix(in srgb, var(--orca-foreground) 10%, transparent); overflow: hidden; }
.m-approx { opacity: .65; margin-right: 1px; }
.m-empty { padding: 18px 10px; text-align: center; color: var(--orca-muted-foreground); font-size: 11px; }
.m-err { padding: 6px 8px; border-radius: 6px; border: 1px solid color-mix(in srgb, var(--mc-bad) 40%, transparent); color: var(--mc-bad); font-size: 11px; }
.m-foot { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 2px 2px 0; font-size: 10px; color: var(--orca-muted-foreground); }
.m-srcs { display: flex; align-items: center; gap: 7px; overflow: hidden; }
.m-src { display: inline-flex; align-items: center; gap: 3px; white-space: nowrap; font: 10px var(--orca-font-mono, monospace); }
.m-src.off { opacity: .45; }
`
