// Flaha Status monitor — run by GitHub Actions every hour.
// Probes every site in sites.json, updates data/*.json, and opens/closes
// GitHub Issues (and optional Telegram messages) when a site goes down/up.
import fs from 'node:fs/promises';
import net from 'node:net';

// Node allows only 250 ms per address when a host has several (IPv4 + IPv6),
// which would report a slow but healthy site as down.
net.setDefaultAutoSelectFamilyAttemptTimeout(5000);

const ROOT = new URL('../', import.meta.url);
const DATA = new URL('data/', ROOT);
const config = JSON.parse(await fs.readFile(new URL('sites.json', ROOT), 'utf8'));
const TIMEOUT = config.timeoutMs ?? 15000;
const SLOW = config.slowMs ?? 3000;
const KEEP_CHECKS_MS = 24 * 3600000;   // response-time chart covers 24h
const KEEP_DAYS = 90;
const KEEP_INCIDENTS = 100;

const readJSON = async (name, fallback) => {
  try { return JSON.parse(await fs.readFile(new URL(name, DATA), 'utf8')); } catch { return fallback; }
};
const writeJSON = (name, value) => fs.writeFile(new URL(name, DATA), JSON.stringify(value, null, 1) + '\n');

const ERRORS = {
  ENOTFOUND: 'DNS lookup failed',
  EAI_AGAIN: 'DNS lookup failed',
  ECONNREFUSED: 'Connection refused',
  ECONNRESET: 'Connection reset',
  UND_ERR_CONNECT_TIMEOUT: 'Connection timed out',
  ETIMEDOUT: 'Connection timed out',
  CERT_HAS_EXPIRED: 'SSL certificate expired',
  ERR_TLS_CERT_ALTNAME_INVALID: 'SSL certificate invalid for domain',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'Self-signed SSL certificate',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'SSL certificate not trusted',
};

async function probeOnce(site) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), site.timeoutMs ?? TIMEOUT);
  const start = performance.now();
  try {
    const res = await fetch(site.url, {
      redirect: 'follow',
      signal: ctrl.signal,
      headers: { 'user-agent': 'FlahaStatus/1.0 (+https://status.flaha.org)', 'cache-control': 'no-cache' },
    });
    let body = '';
    if (site.expect) body = await res.text(); else await res.body?.cancel();
    const ms = Math.round(performance.now() - start);
    if (res.status >= 400) return { ok: false, code: res.status, ms, error: `HTTP ${res.status}` };
    if (site.expect && !body.includes(site.expect)) return { ok: false, code: res.status, ms, error: 'Unexpected page content' };
    return { ok: true, code: res.status, ms, error: null };
  } catch (e) {
    const ms = Math.round(performance.now() - start);
    const code = e.cause?.code || e.code;
    const error = e.name === 'AbortError' ? `No response within ${Math.round((site.timeoutMs ?? TIMEOUT) / 1000)}s`
      : ERRORS[code] || code || e.cause?.message || e.message;
    return { ok: false, code: 0, ms, error };
  } finally {
    clearTimeout(timer);
  }
}

// Retry once before calling a site down, so a single network blip doesn't alert.
async function probe(site) {
  const first = await probeOnce(site);
  if (first.ok) return first;
  await new Promise(r => setTimeout(r, 5000));
  return probeOnce(site);
}

// ---- alerts ----------------------------------------------------------------
const { GITHUB_TOKEN, GITHUB_REPOSITORY, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID } = process.env;
const PAGE = 'https://status.flaha.org';

async function github(path, body, method = 'POST') {
  if (!GITHUB_TOKEN || !GITHUB_REPOSITORY) return null;
  const res = await fetch(`https://api.github.com/repos/${GITHUB_REPOSITORY}${path}`, {
    method,
    headers: { authorization: `Bearer ${GITHUB_TOKEN}`, accept: 'application/vnd.github+json', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) { console.warn(`GitHub API ${path}: ${res.status} ${await res.text()}`); return null; }
  return res.json();
}

async function telegram(text) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return;
  const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text, disable_web_page_preview: true }),
  });
  if (!res.ok) console.warn(`Telegram: ${res.status} ${await res.text()}`);
}

const fmtDuration = ms => {
  const m = Math.round(ms / 60000);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
};

async function alertDown(site, incident) {
  const issue = await github('/issues', {
    title: `🔴 ${site.name} is down`,
    body: `**${site.name}** (${site.url}) stopped responding.\n\n- **Error:** ${incident.error}\n- **Detected:** ${incident.start}\n\nThis issue closes automatically when the site is back. Status page: ${PAGE}`,
    labels: ['incident', site.id],
  });
  if (issue) incident.issue = issue.number;
  await telegram(`🔴 ${site.name} is DOWN\n${site.url}\nError: ${incident.error}\n${PAGE}`);
}

async function alertUp(site, incident) {
  const took = fmtDuration(Date.parse(incident.end) - Date.parse(incident.start));
  if (incident.issue) {
    await github(`/issues/${incident.issue}/comments`, { body: `✅ **${site.name}** is back up (${incident.end}). Downtime: ${took}.` });
    await github(`/issues/${incident.issue}`, { state: 'closed' }, 'PATCH');
  }
  await telegram(`✅ ${site.name} is back UP after ${took}\n${site.url}`);
}

// ---- main ------------------------------------------------------------------
await fs.mkdir(DATA, { recursive: true });
const prev = await readJSON('status.json', { sites: {} });
const history = await readJSON('history.json', {});
const incidents = await readJSON('incidents.json', []);
const now = new Date();
const iso = now.toISOString();
const day = iso.slice(0, 10);

const results = await Promise.all(config.sites.map(async site => [site, await probe(site)]));
const status = { updated: iso, sites: {} };

for (const [site, r] of results) {
  const state = !r.ok ? 'down' : r.ms > (site.slowMs ?? SLOW) ? 'degraded' : 'up';
  const before = prev.sites?.[site.id];
  const since = before && before.status === state ? before.since : iso;
  status.sites[site.id] = { status: state, since, code: r.code, ms: r.ms, error: r.error, checked: iso };
  console.log(`${site.id.padEnd(10)} ${state.padEnd(8)} ${String(r.code).padEnd(4)} ${r.ms}ms ${r.error ?? ''}`);

  const h = (history[site.id] ??= { checks: [], days: {} });
  h.checks.push({ t: iso, s: state[0], ms: r.ms });
  h.checks = h.checks.filter(c => now - Date.parse(c.t) < KEEP_CHECKS_MS);
  const d = (h.days[day] ??= { n: 0, up: 0, ms: 0 });
  d.n++; if (r.ok) { d.up++; d.ms += r.ms; }
  h.days = Object.fromEntries(Object.entries(h.days).sort().slice(-KEEP_DAYS));

  const open = incidents.find(i => i.site === site.id && !i.end);
  if (state === 'down' && !open) {
    const incident = { site: site.id, name: site.name, start: iso, end: null, error: r.error };
    incidents.unshift(incident);
    await alertDown(site, incident);
  } else if (state === 'down' && open) {
    open.error = r.error;
  } else if (state !== 'down' && open) {
    open.end = iso;
    await alertUp(site, open);
  }
}

// Drop sites that were removed from sites.json
for (const id of Object.keys(history)) if (!config.sites.some(s => s.id === id)) delete history[id];

await writeJSON('status.json', status);
await writeJSON('history.json', history);
await writeJSON('incidents.json', incidents.slice(0, KEEP_INCIDENTS));
await fs.copyFile(new URL('sites.json', ROOT), new URL('sites.json', DATA));
