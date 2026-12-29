// BookHive's catalogue for Resenha's server, which can't reach bookhive.buzz from its own machine (Notes/popfeed-feed.md).
// Two questions, nothing else: which catalogue book an ISBN is, and a book's details by its BookHive ID.
//
//   /.netlify/functions/catalog?isbn13=9780316568715   → { "hiveId": "bk_…", asked: { isbn13 } }, or 404 when BookHive's catalogue lacks it
//   /.netlify/functions/catalog?id=bk_…                 → { hiveId, title, authors, cover, year, pages, genres, language, publisher, identifiers, asked: { id } }, or 404
//
// Only lookups: nothing here makes BookHive add a book, so its catalogue grows from readers' own actions alone.
// The server sends CATALOG_KEY in x-catalog-key; without a matching key nothing is answered, so the function's
// quota serves Resenha alone.
//
// Answers are not cached by the CDN; the server keeps every answer and asks each key once, so the CDN saved almost
// nothing. Every 200 and 404 echoes what was asked, `asked: { id }` or `asked: { isbn13 }` (the cleaned 13 digits), so
// the server can refuse an answer meant for another question. Since 2026-12-29, because a cached answer for one book
// was served for another.
import { createHash, timingSafeEqual } from "node:crypto";

const BOOKHIVE = "https://bookhive.buzz/xrpc";

export default async (request) => {
  const key = process.env.CATALOG_KEY;
  if (!key) return answer({ error: "NotConfigured" }, 503);
  if (!sameSecret(request.headers.get("x-catalog-key") ?? "", key)) return answer({ error: "Forbidden" }, 403);
  const url = new URL(request.url);
  const isbn13 = (url.searchParams.get("isbn13") ?? "").replace(/[^0-9Xx]/g, "");
  const id = url.searchParams.get("id") ?? "";
  try {
    if (/^\d{13}$/.test(isbn13)) {
      const found = await json(`${BOOKHIVE}/buzz.bookhive.getBookIdentifiers?isbn13=${isbn13}`);
      const hiveId = found?.bookIdentifiers?.hiveId;
      const asked = { isbn13 };
      return hiveId ? answer({ hiveId, asked }, 200) : answer({ error: "NotFound", asked }, 404);
    }
    if (/^bk_[A-Za-z0-9]{6,40}$/.test(id)) {
      const result = await json(`${BOOKHIVE}/buzz.bookhive.searchBooks?id=${encodeURIComponent(id)}`);
      // Only the book with the very id asked: a search can answer with others, and the first of them is not this book.
      const book = (result?.books ?? []).find((b) => b?.id === id);
      const asked = { id };
      if (!book?.title) return answer({ error: "NotFound", asked }, 404);
      const cover = [book.cover, book.thumbnail].find((c) => typeof c === "string" && c.startsWith("https://")) ?? null;
      return answer({
        hiveId: id,
        title: book.title,
        authors: String(book.authors ?? "").split("\t").filter(Boolean).join(", "),
        cover,
        year: book.publicationYear ?? null,
        pages: book.numPages ?? null,
        genres: (book.genres ?? []).filter((g) => typeof g === "string").slice(0, 6),
        language: typeof book.language === "string" ? book.language : null,
        publisher: typeof book.publisher === "string" ? book.publisher : null,
        // The edition's numbers, for a book's other editions on Resenha's server.
        identifiers: {
          isbn13: typeof book.identifiers?.isbn13 === "string" ? book.identifiers.isbn13 : null,
          isbn10: typeof book.identifiers?.isbn10 === "string" ? book.identifiers.isbn10 : null,
          goodreadsId: typeof book.identifiers?.goodreadsId === "string" ? book.identifiers.goodreadsId : null,
        },
        asked,
      }, 200);
    }
    return answer({ error: "InvalidRequest", message: "isbn13 or id" }, 400);
  } catch (error) {
    console.error(error);
    return answer({ error: "Upstream" }, 502);
  }
};

async function json(url) {
  const response = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10000) });
  if (response.status === 404 || response.status === 400) return null;
  if (!response.ok) throw new Error(`BookHive ${response.status}`);
  return response.json();
}

/** The key compared by digest in constant time, so neither its length nor its bytes show in the time taken. */
function sameSecret(given, expected) {
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

/** Never cached: no-store for the CDN and any other cache. The Vary names both questions and the key, so that even a
 *  cache that ignored no-store would keep one answer per question and key. */
function answer(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Netlify-Vary": "query=id|isbn13,header=x-catalog-key",
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "Netlify-CDN-Cache-Control": "no-store",
    },
  });
}
