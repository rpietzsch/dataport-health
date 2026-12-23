// Ruft die Seite in echtem Chrome auf und schreibt log.csv und README.md fort (neueste Einträge oben).
import { chromium } from 'playwright-core';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const URL_ = process.env.TARGET_URL || 'https://vergabeverfahren.dataport.de/';
// Referenzseiten: belegen, dass die Internetverbindung auf unserer Seite funktioniert hat
const REFS = (process.env.REF_URLS || 'https://www.google.de/ https://de.wikipedia.org/').split(' ');
// Optional: Text, der auf der funktionierenden Seite stehen muss (gegen Wartungsseiten mit Status 200)
const EXPECT = process.env.EXPECT_TEXT || '';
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
function updateReadme(n, result, t, refs) {
  const cell = v => String(v).replace(/\s+/g, ' ').replace(/[|<>]/g, ' ');
  const icon = r => (r === 'ERREICHBAR' ? '🟢' : r === 'NICHT_ERREICHBAR' ? '🔴' : '🟡');
  const detail = r => cell(r.status ? `HTTP ${r.status}` : (r.error.match(/net::\w+/)?.[0] ?? (/Timeout/.test(r.error) ? 'Timeout' : r.error)));
  const old = existsSync(README)
    ? readFileSync(README, 'utf8').split('\n').filter(l => /^\| \d{4}-/.test(l)) : [];
  const row = `| ${berlin(t.start)} | ${n} | ${icon(result)} ${result} | ${detail(t)} | ${refs.map(r => `${icon(classify(r))} ${detail(r)}`).join(' | ')} |`;
  const names = REFS.map(u => new URL(u).hostname);
  writeFileSync(README, `# ${icon(result)} ${result}

**Letzter Abruf:** ${berlin(t.start)} (Europe/Berlin), Versuch ${n}: ${detail(t)}

**Seite:** ${URL_}

Vollständiges Log: [log.csv](log.csv). Hier die letzten ${README_ROWS} Versuche, neueste zuerst.

| Zeit (Berlin) | Versuch | Ergebnis | Detail | ${names.join(' | ')} |
|---|---|---|---|${names.map(() => '---|').join('')}
${[row, ...old].slice(0, README_ROWS).join('\n')}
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

for (let n = 1; n <= MAX_ATTEMPTS; n++) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  // Ziel und Referenzen gleichzeitig, jeweils in einer frischen Browser-Sitzung
  const [t, ...refs] = await Promise.all([
    visit(URL_, `evidence/${stamp}-ziel.png`),
    ...REFS.map((u, i) => visit(u, `evidence/${stamp}-referenz${i + 1}.png`)),
  ]);
  const okCount = refs.filter(good).length;
  const refsOk = `${okCount} von ${refs.length}`;
  let result = classify(t);
  if (result === 'ERREICHBAR' && EXPECT && !t.text.includes(EXPECT)) result = 'UNERWARTETER_INHALT';
  // Ohne eine einzige erreichbare Referenz lag es womöglich an unserer Verbindung
  if (result === 'NICHT_ERREICHBAR' && okCount === 0) result = 'UNKLAR_EIGENE_VERBINDUNG';
  prependLog([csvLine('ZIEL', URL_, n, result, refsOk, t),
    ...refs.map((r, i) => csvLine('REFERENZ', REFS[i], n, classify(r), '', r))]);
  updateReadme(n, result, t, refs);
  writeFileSync(`evidence/${stamp}-ziel.txt`, t.text || t.error);
  if (result === 'ERREICHBAR') break;
  if (n < MAX_ATTEMPTS) await new Promise(r => setTimeout(r, RETRY_MS));
}
await browser.close();
