// Free news search through Google News' public RSS feed (no API key).
// Used by the free oracle: the bot gathers the evidence, the model only judges it.

export interface Article {
  title: string;
  source: string;
  url: string;
  published: Date | null;
  snippet: string;
}

const decode = (s: string) =>
  s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");

const tag = (item: string, name: string) => {
  const m = item.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`));
  return m ? decode(m[1]).trim() : "";
};

const stripHtml = (s: string) => decode(s).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

export async function searchNews(query: string, limit = 8): Promise<Article[]> {
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-US&gl=US&ceid=US:en`;
  const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (compatible; FredictBot/0.1)" }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Google News returned ${res.status}`);
  const xml = await res.text();
  const items = xml.match(/<item>[\s\S]*?<\/item>/g) ?? [];
  return items.slice(0, limit).map((item) => {
    const date = tag(item, "pubDate");
    const source = tag(item, "source");
    let title = tag(item, "title");
    if (source && title.endsWith(` - ${source}`)) title = title.slice(0, -(source.length + 3));
    const snippet = stripHtml(tag(item, "description"));
    return {
      title,
      source,
      url: tag(item, "link"),
      published: date ? new Date(date) : null,
      // The RSS description usually just repeats the title; keep it only when it adds something.
      snippet: snippet.startsWith(title) ? "" : snippet.slice(0, 300),
    };
  });
}

/** Runs several queries and merges the results, newest first, without duplicates. */
export async function gatherNews(queries: string[], perQuery = 8): Promise<Article[]> {
  const results = await Promise.allSettled(queries.map((q) => searchNews(q, perQuery)));
  const seen = new Set<string>();
  const articles: Article[] = [];
  for (const r of results) {
    if (r.status !== "fulfilled") continue;
    for (const a of r.value) {
      const key = a.title.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      articles.push(a);
    }
  }
  return articles.sort((a, b) => (b.published?.getTime() ?? 0) - (a.published?.getTime() ?? 0));
}
