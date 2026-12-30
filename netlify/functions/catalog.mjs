// BookHive's catalogue for Resenha's server, which can't reach bookhive.buzz from its own machine (Notes/popfeed-feed.md).
// Two questions, nothing else: which catalogue book an ISBN is, and a book's details by its BookHive ID.
//
//   /.netlify/functions/catalog?isbn13=9780316568715   → { "hiveId": "bk_…", asked: { isbn13 }, identifiersAgree }, or 404 when BookHive's catalogue lacks it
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
//
// Since 2026-12-30:
// - An ISBN answer says whether the ISBNs BookHive gave for the row are the one asked: `identifiersAgree` is true when
//   its isbn13 is, or its isbn10 converts to it; false when it carries only others; left out when it carries none.
//   The answer is used either way; the server counts the false ones.
// - A second door, for one event only: BookHive removing or reshaping its own method while still serving the shared
//   lexicon's `community.lexicon.media.book.resolveEditions`. A miss (an echoed 404, which the server keeps) is
//   answered only when BookHive clearly said there is no such book: for an ISBN, a 404 named NotFound; for an id, a
//   200 with an empty `books` list. A 200 is answered only when it is provably about what was asked. The second door
//   is asked once after anything else: 501, 500, any 400, any other 404 (BookHive's answer for a method it doesn't
//   have is a plain-text 404), another 4xx, or a 200 that doesn't hold an answer for the question. Never after 401,
//   403, 408, 425, 429, a 5xx other than 500 and 501, a timeout or a network error (the same host, refusing,
//   overloaded or down): those answer 502 as before. Its answer is used only when it is positive and checked: an item
//   must carry the pair asked and a bookhive.buzz id, and an ISBN held by two editions (or by more than one page of
//   them) has no answer. Such an answer carries `via: "editions"`; a book from it has `cover: null` (the second
//   door's cover is BookHive's own image route), `genres: []`, a language name mapped back from BookHive's tag, and
//   null for what the second door lacks. When it finds nothing, or several, the answer is 502 { error:
//   "Unconfirmed", reason: "none" | "ambiguous", hiveIds, asked, via: "editions" }, never a 404, so the server never
//   stores a miss from it. When it fails, the answer is the 502 of a failing BookHive.
// - Time: the first method keeps its 10 s limit and the second door has 4 s, within the server's 15 s wait.
import { createHash, timingSafeEqual } from "node:crypto";

const BOOKHIVE = "https://bookhive.buzz/xrpc";
const EDITIONS = `${BOOKHIVE}/community.lexicon.media.book.resolveEditions`;
const ID = /^bk_[A-Za-z0-9]{6,40}$/;
const FIRST_LIMIT = 10000;
const SECOND_LIMIT = 4000;

export default async (request) => {
  const key = process.env.CATALOG_KEY;
  if (!key) return answer({ error: "NotConfigured" }, 503);
  if (!sameSecret(request.headers.get("x-catalog-key") ?? "", key)) return answer({ error: "Forbidden" }, 403);
  const url = new URL(request.url);
  const isbn13 = (url.searchParams.get("isbn13") ?? "").replace(/[^0-9Xx]/g, "");
  const id = url.searchParams.get("id") ?? "";
  try {
    if (/^\d{13}$/.test(isbn13)) return await byIsbn(isbn13);
    if (ID.test(id)) return await byId(id);
    return answer({ error: "InvalidRequest", message: "isbn13 or id" }, 400);
  } catch (error) {
    console.error(error);
    return answer({ error: "Upstream" }, 502);
  }
};

async function byIsbn(isbn13) {
  const asked = { isbn13 };
  const first = await call(`${BOOKHIVE}/buzz.bookhive.getBookIdentifiers?isbn13=${isbn13}`, {}, FIRST_LIMIT, true);
  const found = first.outcome === "ok" ? first.body?.bookIdentifiers : undefined;
  // Used only when it names a catalogue book; anything else from a 200 is a method reshaped.
  if (isObject(found) && typeof found.hiveId === "string" && ID.test(found.hiveId)) {
    const hiveId = found.hiveId;
    const agree = identifiersAgree(found, isbn13);
    return answer(agree === null ? { hiveId, asked } : { hiveId, asked, identifiersAgree: agree }, 200);
  }
  if (first.outcome === "miss") return answer({ error: "NotFound", asked }, 404);
  if (first.outcome === "failed") throw first.error;

  // Gone or changed: the second door, once. More than one page of editions is as ambiguous as two on one page, and
  // so is one item naming two catalogue ids.
  const results = await editions({ issuer: "isbn13", value: isbn13 }, 10, first);
  const checked = results.items.filter((item) => carries(item, "isbn13", isbn13)).map((item) => [...new Set(hiveIdsOf(item))]);
  const hiveIds = [...new Set(checked.flat())];
  const ambiguous = hiveIds.length > 1 || checked.some((ids) => ids.length > 1) || results.hasMore !== false;
  if (hiveIds.length === 0) return unconfirmed("none", hiveIds, asked);
  if (ambiguous) return unconfirmed("ambiguous", hiveIds, asked);
  return answer({ hiveId: hiveIds[0], asked, via: "editions" }, 200);
}

async function byId(id) {
  const asked = { id };
  const first = await call(`${BOOKHIVE}/buzz.bookhive.searchBooks?id=${encodeURIComponent(id)}`);
  const books = first.outcome === "ok" && Array.isArray(first.body?.books) ? first.body.books : undefined;
  // BookHive answers an unknown id with an empty list: the only miss.
  if (books?.length === 0) return answer({ error: "NotFound", asked }, 404);
  // Only the book with the very id asked, and with a title; anything else from a 200 is a method reshaped.
  const book = books?.find((b) => isObject(b) && b.id === id && typeof b.title === "string" && b.title !== "");
  if (book) {
    const cover = [book.cover, book.thumbnail].find((c) => typeof c === "string" && c.startsWith("https://")) ?? null;
    return answer({
      hiveId: id,
      title: book.title,
      authors: typeof book.authors === "string" ? book.authors.split("\t").filter(Boolean).join(", ") : "",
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
  if (first.outcome === "miss") return answer({ error: "NotFound", asked }, 404);
  if (first.outcome === "failed") throw first.error;

  // Gone or changed: the second door, once. Only the item carrying the id asked, and only with a title.
  const { items } = await editions({ issuer: "bookhive.buzz", value: id }, 5, first);
  const item = items.find((i) => carries(i, "bookhive.buzz", id) && typeof i.title === "string" && i.title !== "");
  if (!item) return unconfirmed("none", [], asked);
  const pairs = pairsOf(item);
  const year = typeof item.publishedDate === "string" ? Number(/^(\d{4})(?:-|$)/.exec(item.publishedDate)?.[1]) : NaN;
  return answer({
    hiveId: id,
    title: item.title,
    // Authors only: role A01, or no role, which the lexicon reads as A01.
    authors: (Array.isArray(item.contributors) ? item.contributors : [])
      .filter((c) => typeof c?.displayName === "string" && c.displayName !== "" && (c.role === undefined || c.role === "A01"))
      .map((c) => c.displayName)
      .join(", "),
    // Not passed on: it is BookHive's own image route, and a stored book is never fetched again.
    cover: null,
    year: year >= 1000 && year <= 9999 ? year : null,
    pages: Number.isInteger(item.pages) && item.pages > 0 ? item.pages : null,
    genres: [],
    language: typeof item.language === "string" ? LANGUAGE_NAMES.get(item.language.toLowerCase()) ?? null : null,
    publisher: typeof item.publisher?.name === "string" ? item.publisher.name : null,
    identifiers: {
      isbn13: pairs.find((p) => p.issuer === "isbn13")?.value ?? null,
      isbn10: null,
      goodreadsId: pairs.find((p) => p.issuer === "goodreads.com")?.value ?? null,
    },
    asked,
    via: "editions",
  }, 200);
}

/** One call to BookHive, sorted by what may follow it:
 *  - ok: a 200, with its body (undefined when it isn't JSON); the caller decides whether it holds an answer;
 *  - miss: only when `notFoundIsMiss`, a 404 whose JSON body is named NotFound;
 *  - failed: no connection, a timeout, 401, 403, 408, 425, 429, or a 5xx other than 500 and 501; nothing more is
 *    asked;
 *  - changed: anything else (501, 500, any 400, any other 404, another 4xx): the method is gone or reshaped, and the
 *    second door may be asked. */
async function call(url, init = {}, limit = FIRST_LIMIT, notFoundIsMiss = false) {
  let status;
  let text;
  try {
    const response = await fetch(url, {
      ...init,
      headers: { accept: "application/json", ...init.headers },
      signal: AbortSignal.timeout(limit),
    });
    status = response.status;
    text = await response.text();
  } catch (error) {
    return { outcome: "failed", error };
  }
  let body;
  try {
    body = text === "" ? undefined : JSON.parse(text);
  } catch {
    body = undefined;
  }
  const error = new Error(`BookHive ${status}`);
  if (status === 200) return { outcome: "ok", status, body, error };
  if (notFoundIsMiss && status === 404 && isObject(body) && body.error === "NotFound") return { outcome: "miss", status };
  if (FAILED.has(status) || (status >= 502 && status <= 599)) return { outcome: "failed", status, error };
  return { outcome: "changed", status, error };
}

/** Statuses below 502 that say the host is refusing or busy, not that the method changed. */
const FAILED = new Set([401, 403, 408, 425, 429]);

/** The second door: resolveEditions for one pair. Its { items, hasMore }; when it fails in any way, the first
 *  call's error is thrown, so the answer is the 502 of a failing BookHive. */
async function editions(pair, limit, first) {
  const second = await call(EDITIONS, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ identifiers: [pair], limit }),
  }, SECOND_LIMIT);
  if (second.outcome === "ok" && Array.isArray(second.body?.items)) {
    return { items: second.body.items, hasMore: second.body.hasMore };
  }
  console.error(second.error ?? new Error(`BookHive editions ${second.status}`));
  throw first.error;
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** An item's identifiers, as { issuer, value } pairs of strings. */
function pairsOf(item) {
  return (Array.isArray(item?.identifiers) ? item.identifiers : [])
    .filter((p) => typeof p?.issuer === "string" && typeof p?.value === "string");
}

function carries(item, issuer, value) {
  return pairsOf(item).some((p) => p.issuer === issuer && p.value === value);
}

/** The item's BookHive ids; an item without one gives none, and so is dropped. */
function hiveIdsOf(item) {
  return pairsOf(item).filter((p) => p.issuer === "bookhive.buzz" && ID.test(p.value)).map((p) => p.value);
}

function unconfirmed(reason, hiveIds, asked) {
  return answer({ error: "Unconfirmed", reason, hiveIds, asked, via: "editions" }, 502);
}

/** true when the row's isbn13 is the one asked or its isbn10 converts to it, false when it carries only others,
 *  null when it carries neither. BookHive's isbn10 column can hold either form. */
function identifiersAgree(found, isbn13) {
  const given = [found.isbn13, found.isbn10]
    .filter((v) => typeof v === "string")
    .map((v) => v.replace(/[^0-9Xx]/g, "").toUpperCase())
    .filter((v) => v !== "");
  if (given.length === 0) return null;
  return given.some((v) => v === isbn13 || (v.length === 10 && isbn13FromIsbn10(v) === isbn13));
}

function isbn13FromIsbn10(isbn10) {
  const base = `978${isbn10.slice(0, 9)}`;
  if (!/^\d{12}$/.test(base)) return undefined;
  const sum = [...base].reduce((total, digit, index) => total + Number(digit) * (index % 2 === 0 ? 1 : 3), 0);
  return `${base}${(10 - (sum % 10)) % 10}`;
}

/** The inverse of BookHive's table of Goodreads language names to tags (its src/data/bookEditions.ts), so the
 *  column holds a name, as searchBooks gives. A tag not in it is null. Keys are lower case. */
const LANGUAGE_NAMES = new Map([
  ["ar", "Arabic"],
  ["bn", "Bengali"],
  ["zh", "Chinese"],
  ["zh-hans", "Chinese Simplified"],
  ["zh-hant", "Chinese Traditional"],
  ["cs", "Czech"],
  ["da", "Danish"],
  ["nl", "Dutch"],
  ["en", "English"],
  ["fi", "Finnish"],
  ["fr", "French"],
  ["de", "German"],
  ["el", "Greek"],
  ["he", "Hebrew"],
  ["hi", "Hindi"],
  ["hu", "Hungarian"],
  ["id", "Indonesian"],
  ["it", "Italian"],
  ["ja", "Japanese"],
  ["ko", "Korean"],
  ["no", "Norwegian"],
  ["fa", "Persian"],
  ["pl", "Polish"],
  ["pt", "Portuguese"],
  ["ro", "Romanian"],
  ["ru", "Russian"],
  ["es", "Spanish"],
  ["sv", "Swedish"],
  ["th", "Thai"],
  ["tr", "Turkish"],
  ["uk", "Ukrainian"],
  ["vi", "Vietnamese"],
]);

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
