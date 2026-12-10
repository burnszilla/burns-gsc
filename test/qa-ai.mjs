// Live QA for generative AI data (scope "generativeAi"): get_ai_performance and the scope argument on
// the summary, rows, top-pages and page drill-down tools. Every number is checked against raw Search
// Console API calls that share no code with the server. Read-only.
// Usage: QA_SITES="https://example.com/,sc-domain:example.org" node test/qa-ai.mjs
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { google } from 'googleapis';
import { fileURLToPath } from 'node:url';
import { loadCredentials, SCOPES } from '../lib/auth.mjs';

const SERVER = fileURLToPath(new URL('../server.mjs', import.meta.url));
const SITES = (process.env.QA_SITES || '').split(',').map((s) => s.trim()).filter(Boolean);
if (!SITES.length) { console.log('Set QA_SITES to one or more Search Console properties.'); process.exit(1); }
let pass = 0; let fail = 0;
const rec = (area, ok, msg, detail) => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'} [${area}] ${msg}${!ok && detail !== undefined ? ' :: ' + JSON.stringify(detail).slice(0, 500) : ''}`); };

const auth = loadCredentials().client([SCOPES.read]);
const wm = google.searchconsole({ version: 'v1', auth });
async function raw(siteUrl, body) {
  try { return (await wm.searchanalytics.query({ siteUrl, requestBody: body })).data; } catch (e) { return { error: e.message }; }
}
const tot = (d) => ({ clicks: d.rows?.[0]?.clicks ?? 0, impressions: d.rows?.[0]?.impressions ?? 0 });
const sum = (rows, k) => rows.reduce((n, r) => n + (r[k] ?? 0), 0);
const near = (a, b, eps = 1e-6) => a === b || (a != null && b != null && Math.abs(a - b) < eps);

const transport = new StdioClientTransport({ command: 'node', args: [SERVER], env: { ...process.env }, stderr: 'pipe' });
let stderr = ''; transport.stderr?.on('data', (d) => { stderr += d; });
const client = new Client({ name: 'qa-ai', version: '0' });
await client.connect(transport);
const { tools } = await client.listTools();
rec('registry', tools.some((t) => t.name === 'get_ai_performance'), 'get_ai_performance is listed');
for (const n of ['get_site_summary', 'query_search_analytics', 'query_top_pages', 'get_page_performance']) {
  rec('registry', !!tools.find((t) => t.name === n)?.inputSchema?.properties?.scope, `${n} takes scope`);
}

function badValues(o, path = '$', out = []) {
  if (typeof o === 'number' && !Number.isFinite(o)) out.push(`${path}=${o}`);
  else if (typeof o === 'string' && /\b(NaN|undefined|Infinity|\[object Object\])\b/.test(o)) out.push(`${path}`);
  else if (Array.isArray(o)) o.forEach((v, i) => badValues(v, `${path}[${i}]`, out));
  else if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) badValues(v, `${path}.${k}`, out);
  return out;
}
async function call(name, args) {
  let r;
  try { r = await client.callTool({ name, arguments: args }); } catch (e) { return { thrown: e.message }; }
  const text = (r.content || []).map((c) => c.text || '').join('\n');
  if (!r.isError) {
    const s = r.structuredContent;
    rec(name, !!s, 'has structuredContent');
    if (s) {
      const bad = badValues(s);
      rec(name, bad.length === 0, 'no NaN, Infinity or undefined', bad.slice(0, 5));
      rec(name, !/—/.test(text), 'no em dash');
    }
    return { s, text };
  }
  return { error: text };
}
const expectError = async (name, args, re, label) => {
  const r = await call(name, args);
  const msg = r.error || r.thrown || '';
  rec(name, !!(r.error || r.thrown) && re.test(msg) && !/\n\s+at .+\.m?js:\d+/.test(msg), `${label} is refused cleanly`, msg.slice(0, 200) || 'no error');
};

for (const site of SITES) {
  console.log(`\n=== ${site}`);
  for (const searchType of ['web', 'discover', 'webMultimodal']) {
    const A = await call('get_ai_performance', { siteUrl: site, searchType, breakdown: 'none' });
    if (!A.s) { rec('get_ai_performance', false, `${searchType}: returned an error`, A.error || A.thrown); continue; }
    const s = A.s; const w = { startDate: s.window.startDate, endDate: s.window.endDate };
    const agg = s.aggregationType;
    const base = { ...w, type: searchType, dataState: s.window.dataState || 'final', aggregationType: agg };
    const rAi = await raw(site, { ...base, scope: 'generativeAi' });
    const rAll = await raw(site, base);
    if (rAi.error || rAll.error) { rec('raw', false, `${searchType}: raw API error`, rAi.error || rAll.error); continue; }
    const ai = tot(rAi); const all = tot(rAll);
    rec('get_ai_performance', s.current.ai.clicks === ai.clicks && s.current.ai.impressions === ai.impressions, `${searchType}: AI totals match raw (${ai.clicks} clicks, ${ai.impressions} impr)`, { tool: s.current.ai, raw: ai });
    rec('get_ai_performance', s.current.overall.clicks === all.clicks && s.current.overall.impressions === all.impressions, `${searchType}: overall totals match raw (${all.clicks}/${all.impressions})`, { tool: s.current.overall, raw: all });
    rec('get_ai_performance', ai.clicks <= all.clicks && ai.impressions <= all.impressions, `${searchType}: AI <= overall in the raw API`, { ai, all });
    if (s.current.nonAi) rec('get_ai_performance', s.current.nonAi.clicks === all.clicks - ai.clicks && s.current.nonAi.impressions === all.impressions - ai.impressions, `${searchType}: nonAi = overall - AI`);
    const shareC = all.clicks ? ai.clicks / all.clicks : null;
    rec('get_ai_performance', s.current.aiShare.clicks == null ? shareC == null : near(s.current.aiShare.clicks, shareC, 1e-4), `${searchType}: aiShare.clicks ${s.current.aiShare.clicks}`, { expect: shareC });
    rec('get_ai_performance', s.status === (ai.impressions > 0 ? 'ok' : 'empty'), `${searchType}: status ${s.status} fits the data`);
    if (s.status === 'empty') rec('get_ai_performance', typeof s.emptyBecause === 'string' && s.emptyBecause.length > 10, `${searchType}: empty result says why`);
    rec('get_ai_performance', !('position' in s.current.ai), `${searchType}: no AI position is reported`);
    // Comparison
    if (s.comparisonPeriod && s.comparison) {
      const cb = { startDate: s.comparison.startDate, endDate: s.comparison.endDate, type: searchType, dataState: base.dataState, aggregationType: agg };
      const pAi = tot(await raw(site, { ...cb, scope: 'generativeAi' }));
      rec('get_ai_performance', s.comparisonPeriod.ai.clicks === pAi.clicks && s.comparisonPeriod.ai.impressions === pAi.impressions, `${searchType}: comparison AI totals match raw (${pAi.clicks}/${pAi.impressions})`, { tool: s.comparisonPeriod.ai, raw: pAi });
      if (s.changes?.basis === 'totals' && s.changes.aiClicksPct != null && pAi.clicks > 0) {
        rec('get_ai_performance', near(s.changes.aiClicksPct, Math.round(10000 * (ai.clicks - pAi.clicks) / pAi.clicks) / 100, 0.02), `${searchType}: aiClicksPct ${s.changes.aiClicksPct}`);
      }
    }
    if (searchType !== 'web' || ai.impressions === 0) continue;

    // Breakdowns, joined rows checked against raw rows.
    for (const breakdown of ['page', 'country', 'device', 'date']) {
      const B = await call('get_ai_performance', { siteUrl: site, breakdown, limit: 25000 });
      const b = B.s?.breakdown;
      if (!b) { rec('get_ai_performance', false, `breakdown ${breakdown}: no breakdown`, B.error); continue; }
      const bAgg = b.aggregationType;
      const rr = await raw(site, { ...w, type: 'web', dataState: base.dataState, aggregationType: bAgg, dimensions: [breakdown], scope: 'generativeAi', rowLimit: 25000 });
      const ro = await raw(site, { ...w, type: 'web', dataState: base.dataState, aggregationType: bAgg, dimensions: [breakdown], rowLimit: 25000 });
      const rawRows = (rr.rows || []).filter((r) => r.impressions > 0);
      const expectRows = breakdown === 'date' ? new Set([...rawRows.map((r) => r.keys[0]), ...(ro.rows || []).map((r) => r.keys[0])]).size : rawRows.length;
      rec('get_ai_performance', b.rows.length === expectRows, `breakdown ${breakdown}: ${b.rows.length} rows, raw has ${expectRows}`);
      const rawBy = new Map(rawRows.map((r) => [r.keys[0], r]));
      const allBy = new Map((ro.rows || []).map((r) => [r.keys[0], r]));
      let mism = 0; let shareBad = 0;
      for (const row of b.rows) {
        const k = row[breakdown]; const keyRaw = breakdown === 'country' ? k?.toLowerCase() : k;
        const x = rawBy.get(keyRaw) || rawBy.get(k);
        if (row.noAiRow ? (x || row.aiClicks !== 0) : (!x || x.clicks !== row.aiClicks || x.impressions !== row.aiImpressions)) mism++;
        const o = allBy.get(keyRaw) || allBy.get(k);
        if (o && row.overallClicks !== o.clicks) mism++;
        if (o && o.clicks > 0 && !near(row.aiClicksShare, (x?.clicks ?? 0) / o.clicks, 1e-4)) shareBad++;
        if (row.aiClicks > (row.overallClicks ?? Infinity)) shareBad++;
      }
      rec('get_ai_performance', mism === 0, `breakdown ${breakdown}: every row matches the raw AI and overall rows`, { mismatches: mism });
      rec('get_ai_performance', shareBad === 0, `breakdown ${breakdown}: row shares are AI over overall and AI <= overall`, { bad: shareBad });
      if (breakdown === 'date' || bAgg === 'byProperty') {
        rec('get_ai_performance', sum(b.rows, 'aiClicks') === ai.clicks || bAgg !== agg, `breakdown ${breakdown}: rows add up to the AI clicks total (${sum(b.rows, 'aiClicks')} vs ${ai.clicks})`);
      }
      if (breakdown === 'date') {
        const dates = b.rows.map((r) => r.date);
        rec('get_ai_performance', dates.every((d, i) => i === 0 || dates[i - 1] < d), 'breakdown date: ascending, no duplicates');
        rec('get_ai_performance', dates.every((d) => d >= w.startDate && d <= w.endDate), 'breakdown date: every day inside the window');
      }
    }

    // Filters
    const P = await call('get_ai_performance', { siteUrl: site, breakdown: 'page', limit: 3 });
    const topPage = P.s?.breakdown?.rows?.[0]?.page;
    if (topPage) {
      const F = await call('get_ai_performance', { siteUrl: site, breakdown: 'none', filters: [{ dimension: 'page', operator: 'equals', expression: topPage }] });
      const fr = tot(await raw(site, { ...w, type: 'web', dataState: base.dataState, aggregationType: 'byPage', scope: 'generativeAi', dimensionFilterGroups: [{ filters: [{ dimension: 'page', operator: 'equals', expression: topPage }] }] }));
      rec('get_ai_performance', F.s?.current?.ai?.clicks === fr.clicks && F.s?.current?.ai?.impressions === fr.impressions, `page filter: totals match raw (${fr.clicks}/${fr.impressions})`, { tool: F.s?.current?.ai, raw: fr });
      rec('get_ai_performance', F.s?.aggregationType === 'byPage', 'page filter: byPage aggregation');
      // get_page_performance with scope
      const G = await call('get_page_performance', { siteUrl: site, pageUrl: topPage, scope: 'generativeAi', startDate: w.startDate, endDate: w.endDate });
      const gRows = G.s?.rows || [];
      rec('get_page_performance', !!G.s && sum(gRows, 'clicks') === fr.clicks, `scope generativeAi: daily clicks add up to the page's AI clicks (${sum(gRows, 'clicks')} vs ${fr.clicks})`, G.error);
      rec('get_page_performance', G.s?.scope === 'generativeAi' && typeof G.s?.scopeNote === 'string', 'echoes scope and the scope note');
    }
    const D = await call('get_ai_performance', { siteUrl: site, breakdown: 'none', device: 'MOBILE' });
    const dr = tot(await raw(site, { ...w, type: 'web', dataState: base.dataState, aggregationType: agg, scope: 'generativeAi', dimensionFilterGroups: [{ filters: [{ dimension: 'device', operator: 'equals', expression: 'MOBILE' }] }] }));
    rec('get_ai_performance', D.s?.current?.ai?.clicks === dr.clicks && D.s?.current?.ai?.impressions === dr.impressions, `device filter: totals match raw (${dr.clicks}/${dr.impressions})`, { tool: D.s?.current?.ai, raw: dr });

    // scope on the other tools
    const S = await call('get_site_summary', { siteUrl: site, scope: 'generativeAi', startDate: w.startDate, endDate: w.endDate });
    rec('get_site_summary', S.s?.totals?.clicks === ai.clicks && S.s?.totals?.impressions === ai.impressions, `scope generativeAi: totals match raw AI (${S.s?.totals?.clicks})`, S.error || S.s?.totals);
    rec('get_site_summary', S.s?.scope === 'generativeAi', 'echoes scope');
    rec('get_site_summary', S.s?.totals?.position == null, `scope generativeAi: no position claimed (${S.s?.totals?.position})`);
    const S0 = await call('get_site_summary', { siteUrl: site, startDate: w.startDate, endDate: w.endDate });
    rec('get_site_summary', S0.s?.totals?.clicks === all.clicks && S0.s?.scope === 'overall', `default scope stays overall (${S0.s?.totals?.clicks})`);
    const Q = await call('query_search_analytics', { siteUrl: site, scope: 'generativeAi', dimensions: ['country'], startDate: w.startDate, endDate: w.endDate });
    rec('query_search_analytics', !!Q.s && Q.s.coverage?.denominator?.clicks === ai.clicks, `scope generativeAi by country: coverage denominator is the AI total (${Q.s?.coverage?.denominator?.clicks})`, Q.error || Q.s?.coverage);
    rec('query_search_analytics', !!Q.s && (Q.s.coverage?.clicksCovered == null || Q.s.coverage.clicksCovered <= 1.001), `coverage ${Q.s?.coverage?.clicksCovered} is a fraction`);
    rec('query_search_analytics', !!Q.s && Q.s.rows.every((r) => r.position == null), 'scope generativeAi rows: no position', Q.s?.rows?.slice(0, 2));
    const T = await call('query_top_pages', { siteUrl: site, scope: 'generativeAi', startDate: w.startDate, endDate: w.endDate, limit: 5 });
    rec('query_top_pages', !!T.s && T.s.rows.length > 0 && T.s.rows[0].page === topPage, `scope generativeAi: top page matches get_ai_performance (${T.s?.rows?.[0]?.page})`, T.error);

    // Window before the AI data start
    const E = await call('get_ai_performance', { siteUrl: site, startDate: '2026-05-01', endDate: '2026-05-31', breakdown: 'none' });
    rec('get_ai_performance', !!E.s && E.s.warnings.some((x) => x.code === 'AI_WINDOW_CLAMPED') && E.s.window.startDate === '2026-05-18' && E.s.requestedStartDate === '2026-05-01', 'window starting before 2026-05-18 is clamped to the data start and says so', E.error || E.s?.window);
    const E3 = await call('get_ai_performance', { siteUrl: site, days: 486, breakdown: 'none' });
    const cl = tot(await raw(site, { startDate: '2026-05-18', endDate: E3.s?.window?.endDate, type: 'web', dataState: 'final', aggregationType: agg }));
    rec('get_ai_performance', !!E3.s && E3.s.current.overall.clicks === cl.clicks, `days 486: overall covers the same days as AI (${E3.s?.current?.overall?.clicks} vs raw ${cl.clicks})`, E3.error);
    rec('get_ai_performance', !!E3.s && E3.s.window.endSource === 'settledThrough', 'clamped default window keeps endSource settledThrough');
    rec('get_ai_performance', !!E.s && E.s.changes?.aiClicksPct == null, 'comparison before the data start reports no AI change', E.s?.changes);
    const E2 = await call('get_ai_performance', { siteUrl: site, startDate: '2026-03-01', endDate: '2026-04-30', breakdown: 'none' });
    rec('get_ai_performance', !!E2.s && E2.s.current.ai.impressions === 0 && E2.s.status === 'empty', 'window entirely before the data start is empty and says so', E2.error || E2.s?.current?.ai);
  }

  // Google rules, refused before the request goes out.
  await expectError('get_ai_performance', { siteUrl: site, searchType: 'image' }, /-32602|Input validation|image/i, 'searchType image');
  await expectError('get_ai_performance', { siteUrl: site, filters: [{ dimension: 'query', expression: 'x' }] }, /-32602|Input validation|query/i, 'query filter');
  await expectError('get_ai_performance', { siteUrl: site, breakdown: 'query' }, /-32602|Input validation/i, 'breakdown query');
  await expectError('query_search_analytics', { siteUrl: site, scope: 'generativeAi', dimensions: ['query'] }, /grouped by query/i, 'scope generativeAi grouped by query');
  await expectError('query_search_analytics', { siteUrl: site, scope: 'generativeAi', dimensions: ['searchAppearance'] }, /search appearance/i, 'scope generativeAi grouped by searchAppearance');
  await expectError('query_search_analytics', { siteUrl: site, scope: 'generativeAi', dimensions: ['page'], branded: 'BRANDED' }, /branded/i, 'scope generativeAi with branded');
  await expectError('query_search_analytics', { siteUrl: site, scope: 'generativeAi', dimensions: ['page'], searchType: 'news' }, /news/i, 'scope generativeAi on news');
  await expectError('query_top_pages', { siteUrl: site, scope: 'generativeAi', sortBy: 'position' }, /position/i, 'scope generativeAi sorted by position');
  await expectError('get_page_performance', { siteUrl: site, scope: 'generativeAi', pageUrl: site.startsWith('http') ? site : 'https://example.com/', query: 'x' }, /query/i, 'scope generativeAi with a query');
  await expectError('get_site_summary', { siteUrl: site, scope: 'aiMode' }, /-32602|Input validation/i, 'unknown scope');
}

await client.close();
console.log(`\nSTDERR: ${stderr.trim() ? stderr.trim().slice(0, 800) : '(none)'}`);
console.log(`${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
