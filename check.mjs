// Ruft die Seiten in echtem Chrome auf und schreibt log.csv und README.md fort (neueste Einträge oben).
import { chromium } from 'playwright-core';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

// Zielseiten. expect (optional): Text, der auf der funktionierenden Seite stehen muss
// (gegen Wartungs- oder Fehlerseiten mit Status 200)
const TARGETS = process.env.TARGETS ? JSON.parse(process.env.TARGETS) : [
  { name: 'vergabeverfahren.dataport.de', url: 'https://vergabeverfahren.dataport.de/' },
  { name: 'fbhh-evergabe.web.hamburg.de', url: 'https://fbhh-evergabe.web.hamburg.de/evergabe.bieter/eva/supplierportal/dataport/subproject/d51ded2a-8278-458b-900b-1925349ff754/details' },
];
// Referenzseiten: belegen, dass die Internetverbindung auf unserer Seite funktioniert hat
const REFS = (process.env.REF_URLS || 'https://www.google.de/ https://de.wikipedia.org/').split(' ');
const LOG = 'log.csv';
const MAX_ATTEMPTS = 3; // 1 Versuch + 2 Retries
const RETRY_MS = Number(process.env.RETRY_MS ?? 30000);

const launch = process.env.CHROME_PATH
  ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' };
const browser = await chromium.launch({ headless: false, ...launch });

async function visit(url, shot) {
  const ctx = await browser.newContext({ locale: 'de-DE', timezoneId: 'Europe/Berlin' });
  const page = await ctx.newPage();
  const r = { start: new Date(), status: '', title: '', finalUrl: '', error: '', text: '' };
  try {
    const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    r.status = res?.status() ?? '';
    await page.waitForLoadState('load', { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(2000);
    r.title = await page.title();
    r.text = await page.locator('body').innerText({ timeout: 5000 });
  } catch (e) {
    r.error = e.message.split('\n')[0];
  }
  r.ms = Date.now() - r.start;
  r.finalUrl = page.url();
  if (shot) await page.screenshot({ path: shot, timeout: 15000 }).catch(() => {});
  await ctx.close();
  return r;
}

const good = r => !r.error && r.status >= 200 && r.status < 400;
const run = process.env.GITHUB_RUN_ID
  ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : '';
mkdirSync('evidence', { recursive: true });
const HEADER = 'zeit_utc,zeit_berlin,rolle,url,versuch,ergebnis,http_status,referenzen_ok,fehler,seitentitel,end_url,dauer_ms,browser,run';
const README = 'README.md';
const README_ROWS = 300; // die Startseite zeigt die letzten Versuche, log.csv enthält alles
const berlin = d => d.toLocaleString('sv-SE', { timeZone: 'Europe/Berlin' });

// Neue Zeilen direkt unter die Kopfzeile setzen: neueste zuerst
function prependLog(lines) {
  const old = existsSync(LOG) ? readFileSync(LOG, 'utf8').split('\n').slice(1).join('\n') : '';
  writeFileSync(LOG, `${HEADER}\n${lines.join('\n')}\n${old}`);
}
const icon = r => (r === 'ERREICHBAR' ? '🟢' : r === 'NICHT_ERREICHBAR' ? '🔴' : '🟡');
const cell = v => String(v).replace(/\s+/g, ' ').replace(/[|<>]/g, ' ');
const detail = r => cell(r.status ? `HTTP ${r.status}` : (r.error.match(/net::\w+/)?.[0] ?? (/Timeout/.test(r.error) ? 'Timeout' : r.error)));
const latest = new Map(); // letzter Stand je Zielseite in dieser Runde

// Tagesübersicht aus dem gesamten Log: Je Tag und Seite zählt pro Runde nur der letzte Versuch
function dailySummary() {
  const total = '**Gesamt**';
  const pages = [...TARGETS.map(t => ({ url: t.url, name: t.name })),
    ...REFS.map(url => ({ url, name: `${new URL(url).hostname} (Referenz)` }))];
  const days = new Map([[total, new Map()]]);
  const newer = new Map(); // Versuchsnummer der nächstneueren Zeile je Seite
  for (const l of readFileSync(LOG, 'utf8').split('\n').slice(1)) {
    const [, zeit, , url, versuch, ergebnis] = l.slice(1).split('","');
    if (!ergebnis) continue;
    // Log ist neueste zuerst: Folgt auf diese Zeile ein Versuch 1, war sie die letzte ihrer Runde
    const last = (newer.get(url) ?? '1') === '1';
    newer.set(url, versuch);
    if (!last) continue;
    const day = zeit.slice(0, 10);
    if (!days.has(day)) days.set(day, new Map());
    for (const d of [total, day]) {
      const c = days.get(d).get(url) ?? { '🟢': 0, '🔴': 0, '🟡': 0, n: 0 };
      c[icon(ergebnis)]++;
      c.n++;
      days.get(d).set(url, c);
    }
  }
  const share = c => (!c ? '–' : ['🟢', '🔴', '🟡'].filter(i => i !== '🟡' || c[i])
    .map(i => `${i} ${(100 * c[i] / c.n).toFixed(1)} %`).join(' / '));
  const rows = [...days].map(([d, m]) =>
    `| ${d} | ${Math.max(0, ...[...m.values()].map(c => c.n))} | ${pages.map(p => share(m.get(p.url))).join(' | ')} |`);
  return `| Tag (Berlin) | Abrufe | ${pages.map(p => p.name).join(' | ')} |
|---|---|${pages.map(() => '---|').join('')}
${rows.join('\n')}`;
}

function updateReadme(n, checks, refs) {
  // Zeilen aus der Zeit mit nur einer Zielseite haben eine Spalte weniger: Seite ergänzen
  const old = existsSync(README)
    ? readFileSync(README, 'utf8').split('\n').filter(l => /^\| \d{4}-\d\d-\d\d \d/.test(l))
      .map(l => l.replace(/^(\| [\d: -]+ \|) (\d+ \|)/, `$1 ${TARGETS[0].name} | $2`)) : [];
  const refCells = refs.map(r => `${icon(classify(r))} ${detail(r)}`).join(' | ');
  const rows = checks.map(c =>
    `| ${berlin(c.r.start)} | ${c.target.name} | ${n} | ${icon(c.result)} ${c.result} | ${detail(c.r)} | ${refCells} |`);
  const names = REFS.map(u => new URL(u).hostname);
  const status = TARGETS.map(t => {
    const c = latest.get(t);
    return `## ${icon(c.result)} ${t.name}: ${c.result}\n\n**Letzter Abruf:** ${berlin(c.r.start)} (Europe/Berlin), Versuch ${c.n}: ${detail(c.r)}\n\n<${t.url}>`;
  });
  writeFileSync(README, `# Erreichbarkeit

## Tagesübersicht

Anteil erreichbar 🟢 / nicht erreichbar 🔴. Je Abruf (alle 5 Minuten) zählt der letzte Versuch.

${dailySummary()}

${status.join('\n\n')}

## Verlauf

Vollständiges Log: [log.csv](log.csv). Hier die letzten ${README_ROWS} Einträge, neueste zuerst.

| Zeit (Berlin) | Seite | Versuch | Ergebnis | Detail | ${names.join(' | ')} |
|---|---|---|---|---|${names.map(() => '---|').join('')}
${[...rows, ...old].slice(0, README_ROWS).join('\n')}
`);
}

function csvLine(rolle, url, n, result, refsOk, r) {
  const line = [r.start.toISOString(), berlin(r.start), rolle, url, n, result, r.status, refsOk, r.error,
    r.title, r.finalUrl, r.ms, `Chrome ${browser.version()}`, run]
    .map(v => `"${String(v).replace(/\s+/g, ' ').replaceAll('"', '""')}"`).join(',');
  console.log(line);
  return line;
}
function classify(r) {
  if (good(r)) return 'ERREICHBAR';
  return [401, 403, 429].includes(r.status) ? 'ABGEWIESEN' : 'NICHT_ERREICHBAR';
}

let open = TARGETS; // Zielseiten, die noch nicht erreichbar waren
for (let n = 1; n <= MAX_ATTEMPTS && open.length; n++) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  // Ziele und Referenzen gleichzeitig, jeweils in einer frischen Browser-Sitzung
  const [hits, refs] = await Promise.all([
    Promise.all(open.map(t => visit(t.url, `evidence/${stamp}-ziel${TARGETS.indexOf(t) + 1}.png`))),
    Promise.all(REFS.map((u, i) => visit(u, `evidence/${stamp}-referenz${i + 1}.png`))),
  ]);
  const okCount = refs.filter(good).length;
  const checks = open.map((target, i) => {
    const r = hits[i];
    let result = classify(r);
    if (result === 'ERREICHBAR' && target.expect && !r.text.includes(target.expect)) result = 'UNERWARTETER_INHALT';
    // Ohne eine einzige erreichbare Referenz lag es womöglich an unserer Verbindung
    if (result === 'NICHT_ERREICHBAR' && okCount === 0) result = 'UNKLAR_EIGENE_VERBINDUNG';
    writeFileSync(`evidence/${stamp}-ziel${TARGETS.indexOf(target) + 1}.txt`, r.text || r.error);
    latest.set(target, { result, r, n });
    return { target, r, result };
  });
  prependLog([
    ...checks.map(c => csvLine('ZIEL', c.target.url, n, c.result, `${okCount} von ${refs.length}`, c.r)),
    ...refs.map((r, i) => csvLine('REFERENZ', REFS[i], n, classify(r), '', r))]);
  updateReadme(n, checks, refs);
  // Nur die nicht erreichbaren Seiten erneut versuchen
  open = checks.filter(c => c.result !== 'ERREICHBAR').map(c => c.target);
  if (open.length && n < MAX_ATTEMPTS) await new Promise(r => setTimeout(r, RETRY_MS));
}
await browser.close();
