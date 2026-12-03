import { getDb } from '../database';

/*
 * The shop's own answers.
 *
 * These are the sentences the operator wants customers to hear: what to do when
 * the coin was not counted, why the session paused, how the trial works. The
 * responder is given the few articles that match the customer's words and is
 * told to answer from them, which keeps replies factual for this shop instead
 * of generic advice from the internet.
 *
 * Matching is keyword overlap, deliberately: no embeddings, no extra service,
 * no latency on a Raspberry Pi. A handful of articles with good keywords is
 * enough to recognise "hindi na ako makaconnect" or "my time disappeared".
 */

export interface SupportArticle {
  id: number;
  title: string;
  keywords: string;
  answer: string;
  lang: string;
  enabled: number;
  updated_at: string | null;
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'you', 'your', 'are', 'what', 'why', 'how', 'can', 'not', 'but', 'with',
  'this', 'that', 'have', 'has', 'was', 'were', 'from', 'they', 'them', 'there', 'here', 'about',
  'ang', 'ng', 'mga', 'ako', 'ako', 'ko', 'mo', 'ba', 'na', 'po', 'hindi', 'wala', 'may', 'meron',
  'yung', 'iyon', 'ito', 'kasi', 'para', 'naman', 'lang', 'pag', 'kapag', 'saan', 'bakit', 'paano',
]);

function tokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const word of String(text || '').toLowerCase().split(/[^a-z0-9ñ]+/)) {
    if (word.length < 3 || STOPWORDS.has(word)) continue;
    out.add(word);
  }
  return out;
}

export function loadArticles(onlyEnabled = true): SupportArticle[] {
  try {
    const db = getDb();
    const sql = onlyEnabled
      ? 'SELECT id, title, keywords, answer, lang, enabled, updated_at FROM support_kb WHERE enabled = 1 ORDER BY id ASC'
      : 'SELECT id, title, keywords, answer, lang, enabled, updated_at FROM support_kb ORDER BY id ASC';
    return db.prepare(sql).all() as SupportArticle[];
  } catch {
    return [];
  }
}

/**
 * The articles that speak to this message, best first.
 *
 * Title words count double: they are the operator's own summary of the issue,
 * while the keyword list is where synonyms and Tagalog variants live.
 */
export function matchArticles(text: string, limit = 3): SupportArticle[] {
  const wanted = tokens(text);
  if (!wanted.size) return [];

  const scored = loadArticles().map((article) => {
    const keywords = tokens(article.keywords);
    const title = tokens(article.title);
    let score = 0;
    for (const word of wanted) {
      if (keywords.has(word)) score += 2;
      if (title.has(word)) score += 3;
    }
    return { article, score };
  }).filter((row) => row.score > 0);

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, Math.max(1, limit)).map((row) => row.article);
}

export interface ArticleInput {
  title?: unknown;
  keywords?: unknown;
  answer?: unknown;
  lang?: unknown;
  enabled?: unknown;
}

/** Create or update one article. Returns the stored row. */
export function saveArticle(id: number | null, patch: ArticleInput): SupportArticle {
  const title = String(patch.title ?? '').trim().slice(0, 80);
  const answer = String(patch.answer ?? '').trim().slice(0, 1200);
  const keywords = String(patch.keywords ?? '').trim().slice(0, 300);
  const lang = ['auto', 'en', 'fil'].includes(String(patch.lang || '')) ? String(patch.lang) : 'auto';
  const enabled = patch.enabled === undefined ? 1 : (patch.enabled ? 1 : 0);
  if (!title) throw new Error('Title is required');
  if (!answer) throw new Error('Answer is required');

  const db = getDb();
  if (id) {
    db.prepare(
      `UPDATE support_kb SET title = ?, keywords = ?, answer = ?, lang = ?, enabled = ?, updated_at = datetime('now') WHERE id = ?`,
    ).run(title, keywords, answer, lang, enabled, id);
    return db.prepare('SELECT * FROM support_kb WHERE id = ?').get(id) as SupportArticle;
  }

  const info = db.prepare(
    `INSERT INTO support_kb (title, keywords, answer, lang, enabled) VALUES (?, ?, ?, ?, ?)`,
  ).run(title, keywords, answer, lang, enabled);
  return db.prepare('SELECT * FROM support_kb WHERE id = ?').get(info.lastInsertRowid) as SupportArticle;
}

export function deleteArticle(id: number): boolean {
  const info = getDb().prepare('DELETE FROM support_kb WHERE id = ?').run(id);
  return info.changes > 0;
}
