#!/usr/bin/env node
'use strict';

// Load .env if present (npm install dotenv, or set ANTHROPIC_API_KEY in shell)
try { require('dotenv').config(); } catch (_) {}

const RSSParser = require('rss-parser');
const Database = require('better-sqlite3');
const Anthropic = require('@anthropic-ai/sdk');
const { compareTwoStrings } = require('string-similarity');
const path = require('path');
const fs = require('fs');

const DB_PATH = path.join(__dirname, 'news.db');
const HTML_PATH = path.join(__dirname, 'index.html');
const SIMILARITY_THRESHOLD = 0.7;

const RSS_QUERIES = [
  'satellite manufacturing',
  'satellite operations',
  'satellite constellation',
  'space manufacturing',
  'smallsat production',
  'NewSpace industry',
  'LEO satellite',
  'GEO satellite operator',
];

function buildGoogleNewsUrl(query) {
  const encoded = encodeURIComponent(query);
  return `https://news.google.com/rss/search?q=${encoded}&hl=en-US&gl=US&ceid=US:en`;
}

function initDb(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS articles (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      guid        TEXT    UNIQUE,
      title       TEXT    NOT NULL,
      link        TEXT,
      pub_date    TEXT,
      source      TEXT,
      category    TEXT,
      summary     TEXT,
      importance  INTEGER,
      fetched_at  TEXT    NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_pub_date ON articles(pub_date DESC);
    CREATE INDEX IF NOT EXISTS idx_importance ON articles(importance DESC);
  `);
}

async function fetchFeeds() {
  const parser = new RSSParser({
    timeout: 15000,
    headers: {
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      'Accept': 'application/rss+xml, application/xml, text/xml, */*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      'Cache-Control': 'no-cache',
    },
  });
  const seen = new Map(); // guid -> item
  const results = [];

  for (const query of RSS_QUERIES) {
    const url = buildGoogleNewsUrl(query);
    try {
      const feed = await parser.parseURL(url);
      for (const item of feed.items || []) {
        const guid = item.guid || item.link;
        if (guid && !seen.has(guid)) {
          seen.set(guid, true);
          results.push({
            guid,
            title: (item.title || '').replace(/\s*-\s*[^-]+$/, '').trim(), // strip source suffix
            link: item.link || '',
            pub_date: item.pubDate || item.isoDate || new Date().toISOString(),
            source: item.source?.name || extractSource(item.title || ''),
          });
        }
      }
    } catch (err) {
      console.warn(`[WARN] Failed to fetch "${query}": ${err.message}`);
    }
  }
  return results;
}

function extractSource(title) {
  const match = title.match(/-\s*([^-]+)$/);
  return match ? match[1].trim() : 'Unknown';
}

function deduplicateByTitle(articles) {
  const kept = [];
  for (const article of articles) {
    const isDup = kept.some(
      (k) => compareTwoStrings(article.title.toLowerCase(), k.title.toLowerCase()) >= SIMILARITY_THRESHOLD
    );
    if (!isDup) kept.push(article);
  }
  return kept;
}

async function classifyArticles(articles, db) {
  const client = new Anthropic();
  const existingGuids = new Set(
    db.prepare('SELECT guid FROM articles').all().map((r) => r.guid)
  );

  const toClassify = articles.filter((a) => !existingGuids.has(a.guid));
  if (toClassify.length === 0) {
    console.log('[INFO] No new articles to classify.');
    return;
  }

  console.log(`[INFO] Classifying ${toClassify.length} new articles...`);

  // Batch into groups of 10 to stay within rate limits
  const BATCH = 10;
  const insert = db.prepare(`
    INSERT OR IGNORE INTO articles (guid, title, link, pub_date, source, category, summary, importance, fetched_at)
    VALUES (@guid, @title, @link, @pub_date, @source, @category, @summary, @importance, @fetched_at)
  `);

  for (let i = 0; i < toClassify.length; i += BATCH) {
    const batch = toClassify.slice(i, i + BATCH);
    const titlesBlock = batch.map((a, idx) => `${idx + 1}. ${a.title}`).join('\n');

    let parsed;
    try {
      const msg = await client.messages.create({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 1024,
        system: `You are a space industry analyst. For each headline, return a JSON array where each element has:
- "category": one of ["Satellite Manufacturing","Satellite Operations","Launch","Regulation & Policy","Investment & M&A","Technology","Other"]
- "summary": exactly 2 sentences summarising the article
- "importance": integer 1–5 (5 = major industry impact)
Respond with ONLY the JSON array, no markdown fences.`,
        messages: [
          {
            role: 'user',
            content: `Classify these ${batch.length} space industry headlines:\n\n${titlesBlock}`,
          },
        ],
      });

      parsed = JSON.parse(msg.content[0].text);
    } catch (err) {
      console.warn(`[WARN] Classification failed for batch ${i / BATCH + 1}: ${err.message}`);
      // Store unclassified so we don't re-fetch
      parsed = batch.map(() => ({ category: 'Other', summary: '', importance: 3 }));
    }

    const now = new Date().toISOString();
    const insertMany = db.transaction((rows) => {
      for (const row of rows) insert.run(row);
    });

    insertMany(
      batch.map((a, idx) => ({
        ...a,
        category: parsed[idx]?.category ?? 'Other',
        summary: parsed[idx]?.summary ?? '',
        importance: Number(parsed[idx]?.importance ?? 3),
        fetched_at: now,
      }))
    );

    // Respect Haiku rate limits: small pause between batches
    if (i + BATCH < toClassify.length) {
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  console.log(`[INFO] Stored ${toClassify.length} articles.`);
}

function generateHtml(db) {
  const articles = db
    .prepare(
      `SELECT * FROM articles ORDER BY importance DESC, pub_date DESC LIMIT 200`
    )
    .all();

  const byCategory = {};
  for (const a of articles) {
    (byCategory[a.category] = byCategory[a.category] || []).push(a);
  }

  const categoryOrder = [
    'Satellite Manufacturing',
    'Satellite Operations',
    'Launch',
    'Investment & M&A',
    'Technology',
    'Regulation & Policy',
    'Other',
  ];

  const importanceColor = (n) =>
    ['', '#ef4444', '#f97316', '#eab308', '#22c55e', '#3b82f6'][n] || '#6b7280';

  const importanceLabel = (n) =>
    ['', 'Low', 'Low-Med', 'Medium', 'High', 'Critical'][n] || '';

  let sectionsHtml = '';
  for (const cat of categoryOrder) {
    const items = byCategory[cat];
    if (!items || items.length === 0) continue;

    const cards = items
      .map((a) => {
        const date = a.pub_date
          ? new Date(a.pub_date).toLocaleDateString('en-US', {
              month: 'short',
              day: 'numeric',
              year: 'numeric',
            })
          : '';
        const imp = a.importance || 3;
        return `
        <article class="card">
          <div class="card-header">
            <span class="badge" style="background:${importanceColor(imp)}">${importanceLabel(imp)} (${imp}/5)</span>
            <span class="source">${escHtml(a.source || '')}</span>
            <span class="date">${date}</span>
          </div>
          <h3><a href="${escHtml(a.link)}" target="_blank" rel="noopener">${escHtml(a.title)}</a></h3>
          ${a.summary ? `<p class="summary">${escHtml(a.summary)}</p>` : ''}
        </article>`;
      })
      .join('');

    sectionsHtml += `
      <section>
        <h2>${escHtml(cat)} <span class="count">${items.length}</span></h2>
        <div class="grid">${cards}</div>
      </section>`;
  }

  const totalCount = articles.length;
  const lastUpdated = new Date().toLocaleString('en-US', { timeZoneName: 'short' });

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Space Industry News</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; line-height: 1.6; }
    header { background: #1e293b; border-bottom: 1px solid #334155; padding: 1.25rem 2rem; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: .5rem; }
    header h1 { font-size: 1.4rem; font-weight: 700; color: #f8fafc; letter-spacing: -.02em; }
    header h1 span { color: #38bdf8; }
    .meta { font-size: .8rem; color: #94a3b8; }
    main { max-width: 1280px; margin: 0 auto; padding: 2rem 1.5rem; }
    section { margin-bottom: 2.5rem; }
    h2 { font-size: 1.05rem; font-weight: 600; color: #94a3b8; text-transform: uppercase; letter-spacing: .08em; margin-bottom: 1rem; border-bottom: 1px solid #1e293b; padding-bottom: .5rem; display: flex; align-items: center; gap: .5rem; }
    .count { background: #334155; color: #94a3b8; font-size: .75rem; padding: .1rem .45rem; border-radius: 999px; font-weight: 500; text-transform: none; letter-spacing: 0; }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 1rem; }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 10px; padding: 1rem 1.15rem; transition: border-color .15s; }
    .card:hover { border-color: #38bdf8; }
    .card-header { display: flex; align-items: center; gap: .5rem; margin-bottom: .55rem; flex-wrap: wrap; }
    .badge { font-size: .7rem; font-weight: 600; color: #fff; padding: .15rem .5rem; border-radius: 999px; white-space: nowrap; }
    .source { font-size: .75rem; color: #64748b; margin-left: auto; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 120px; }
    .date { font-size: .72rem; color: #475569; white-space: nowrap; }
    h3 { font-size: .92rem; font-weight: 600; margin-bottom: .4rem; }
    h3 a { color: #e2e8f0; text-decoration: none; }
    h3 a:hover { color: #38bdf8; }
    .summary { font-size: .82rem; color: #94a3b8; }
    footer { text-align: center; padding: 2rem; color: #475569; font-size: .8rem; }
  </style>
</head>
<body>
  <header>
    <h1>&#x1F6F0; <span>Space Industry</span> News</h1>
    <span class="meta">${totalCount} articles &bull; Updated ${lastUpdated}</span>
  </header>
  <main>${sectionsHtml}</main>
  <footer>Auto-refreshed every 30 min &bull; Powered by Google News RSS + Claude Haiku</footer>
</body>
</html>`;

  fs.writeFileSync(HTML_PATH, html, 'utf8');
  console.log(`[INFO] HTML written to ${HTML_PATH}`);
}

function escHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function main() {
  console.log(`[${new Date().toISOString()}] Starting space news aggregator...`);

  const db = new Database(DB_PATH);
  initDb(db);

  const raw = await fetchFeeds();
  console.log(`[INFO] Fetched ${raw.length} unique articles from RSS.`);

  const deduped = deduplicateByTitle(raw);
  console.log(`[INFO] ${deduped.length} articles after deduplication.`);

  await classifyArticles(deduped, db);
  generateHtml(db);

  db.close();
  console.log(`[${new Date().toISOString()}] Done.`);
}

main().catch((err) => {
  console.error('[ERROR]', err);
  process.exit(1);
});
