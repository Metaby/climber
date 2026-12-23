/**
 * Web search via SearXNG (JSON API) and a readable-text page fetcher.
 * The SearXNG URL comes from the relay config (mcp entry of type "searxng").
 */
export interface SearchResult { title: string; url: string; snippet: string }

export async function searxngSearch(
  query: string,
  baseUrl: string,
  fetchFn: typeof fetch = fetch,
): Promise<SearchResult[]> {
  const url = `${baseUrl.replace(/\/+$/, "")}/search?q=${encodeURIComponent(query)}&format=json`;
  const res = await fetchFn(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`SearXNG: ${res.status}`);
  const body = (await res.json()) as { results?: { title: string; url: string; content?: string }[] };
  return (body.results ?? []).map((r) => ({ title: r.title, url: r.url, snippet: r.content ?? "" }));
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|noscript|svg|head)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\/(p|div|section|article|h[1-6]|li|tr|br|pre|blockquote)>|<br\s*\/?>/gi, "\n")
    .replace(/<li[^>]*>/gi, "\n- ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e: string) =>
      e[0] === "#" ? String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : ENTITIES[e.toLowerCase()] ?? m)
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/\n\s*\n\s*\n+/g, "\n\n")
    .trim();
}

export async function fetchText(url: string, offset = 0, fetchFn: typeof fetch = fetch): Promise<string> {
  if (!/^https?:\/\//i.test(url)) throw new Error("only http(s) URLs can be fetched");
  const res = await fetchFn(url, { signal: AbortSignal.timeout(20_000), headers: { "user-agent": "Mozilla/5.0 (compatible; climber-fetch)" }, redirect: "follow" });
  if (!res.ok) throw new Error(`fetch ${res.status}`);
  const type = res.headers.get("content-type") ?? "";
  const raw = await res.text();
  const text = /html/i.test(type) || /^\s*</.test(raw) ? htmlToText(raw) : raw;
  const chunk = 20_000;
  const part = text.slice(offset, offset + chunk);
  return offset + chunk < text.length ? `${part}\n… [${text.length - offset - chunk} more characters; call again with offset ${offset + chunk}]` : part;
}
