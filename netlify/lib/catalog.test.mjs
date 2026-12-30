// node --test netlify/lib/catalog.test.mjs
// Kept outside netlify/functions, where every top-level file is a function.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import catalog from "../functions/catalog.mjs";

const KEY = "test-key-not-a-real-one";
const VARY = "query=id|isbn13,header=x-catalog-key";
const realFetch = globalThis.fetch;
const realKey = process.env.CATALOG_KEY;
let asked;

/** BookHive stood in for: each call is noted, and `reply` decides the answer. */
function bookhive(reply) {
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    const [status, body] = reply(String(url));
    return new Response(body === undefined ? "" : JSON.stringify(body), { status });
  };
}

function request(query, key = KEY) {
  const headers = key === null ? {} : { "x-catalog-key": key };
  return new Request(`https://resenha.example/.netlify/functions/catalog?${query}`, { headers });
}

function assertUncached(response) {
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("netlify-cdn-cache-control"), "no-store");
  assert.equal(response.headers.get("netlify-vary"), VARY);
}

beforeEach(() => {
  asked = [];
  process.env.CATALOG_KEY = KEY;
  bookhive(() => { throw new Error("BookHive should not be asked"); });
});

afterEach(() => {
  globalThis.fetch = realFetch;
  if (realKey === undefined) delete process.env.CATALOG_KEY;
  else process.env.CATALOG_KEY = realKey;
});

const BOOK = {
  id: "bk_aaaaaaaaaaaaaaaaaaaa",
  title: "The Asked Book",
  authors: "One Author\tAnother Author",
  cover: "https://covers.example/a.jpg",
  publicationYear: 2020,
  numPages: 300,
  genres: ["Fiction"],
  language: "en",
  publisher: "A Publisher",
  identifiers: { isbn13: "9780000000002", isbn10: "0000000000", goodreadsId: "123" },
};
const OTHER = { ...BOOK, id: "bk_bbbbbbbbbbbbbbbbbbbb", title: "Another Book" };

test("no key or a wrong key answers 403 and never asks BookHive", async () => {
  for (const key of [null, "", "wrong-key"]) {
    const response = await catalog(request(`id=${BOOK.id}`, key));
    assert.equal(response.status, 403);
    assertUncached(response);
  }
  assert.deepEqual(asked, []);
});

test("an id answer is the book with that id, and echoes it", async () => {
  bookhive(() => [200, { books: [OTHER, BOOK] }]);
  const response = await catalog(request(`id=${BOOK.id}`));
  assert.equal(response.status, 200);
  assertUncached(response);
  const body = await response.json();
  assert.deepEqual(body.asked, { id: BOOK.id });
  assert.equal(body.hiveId, BOOK.id);
  assert.equal(body.title, "The Asked Book");
  assert.equal(body.authors, "One Author, Another Author");
  assert.equal(body.cover, "https://covers.example/a.jpg");
  assert.equal(body.year, 2020);
  assert.equal(body.pages, 300);
  assert.deepEqual(body.genres, ["Fiction"]);
  assert.equal(body.language, "en");
  assert.equal(body.publisher, "A Publisher");
  assert.deepEqual(body.identifiers, { isbn13: "9780000000002", isbn10: "0000000000", goodreadsId: "123" });
  assert.equal(asked.length, 1);
  assert.ok(asked[0].includes(`searchBooks?id=${BOOK.id}`), asked[0]);
});

test("a BookHive answer holding only another book is neither that book nor a miss", async () => {
  // The same stub answers the second door, which then fails: the 502 of a failing BookHive.
  bookhive(() => [200, { books: [OTHER] }]);
  const realError = console.error;
  console.error = () => {};
  try {
    const response = await catalog(request(`id=${BOOK.id}`));
    assert.notEqual(response.status, 200);
    assert.notEqual(response.status, 404);
    assert.equal(response.status, 502);
    assertUncached(response);
    assert.deepEqual(await response.json(), { error: "Upstream" });
  } finally {
    console.error = realError;
  }
});

test("an ISBN hit echoes the cleaned ISBN", async () => {
  bookhive(() => [200, { bookIdentifiers: { hiveId: BOOK.id } }]);
  const response = await catalog(request("isbn13=978-0-00-000000-2"));
  assert.equal(response.status, 200);
  assertUncached(response);
  assert.deepEqual(await response.json(), { hiveId: BOOK.id, asked: { isbn13: "9780000000002" } });
  assert.ok(asked[0].endsWith("getBookIdentifiers?isbn13=9780000000002"), asked[0]);
});

test("an ISBN miss echoes the cleaned ISBN", async () => {
  bookhive(() => [404, { error: "NotFound", message: "Book not found" }]);
  const response = await catalog(request("isbn13=978 0000000002"));
  assert.equal(response.status, 404);
  assertUncached(response);
  assert.deepEqual(await response.json(), { error: "NotFound", asked: { isbn13: "9780000000002" } });
});

test("an upstream 500 answers 502, uncached", async () => {
  bookhive(() => [500, { error: "boom" }]);
  const realError = console.error;
  console.error = () => {};
  try {
    for (const query of [`id=${BOOK.id}`, "isbn13=9780000000002"]) {
      const response = await catalog(request(query));
      assert.equal(response.status, 502);
      assertUncached(response);
    }
  } finally {
    console.error = realError;
  }
});

test("a malformed question answers 400 and a missing key 503, both uncached and without asking BookHive", async () => {
  const bad = await catalog(request("id=nonsense"));
  assert.equal(bad.status, 400);
  assertUncached(bad);
  delete process.env.CATALOG_KEY;
  const unset = await catalog(request(`id=${BOOK.id}`));
  assert.equal(unset.status, 503);
  assertUncached(unset);
  assert.deepEqual(asked, []);
});

// The second door (2026-12-30): resolveEditions, asked once when BookHive's own method is gone or changed.

const EDITIONS = "community.lexicon.media.book.resolveEditions";
const ISBN = "9780306406157";
const ISBN10 = "0306406152";
let posts;

/** BookHive stood in for, both doors: `first` answers the GETs and `second` the POST to resolveEditions. Each is
 *  [status, body] (a string body is sent as is) or a function that throws. Every POST's JSON input is kept. */
function doors(first, second = () => { throw new Error("the second door should not be asked"); }) {
  globalThis.fetch = async (url, init = {}) => {
    asked.push(String(url));
    const isPost = String(url).endsWith(EDITIONS);
    if (isPost) {
      assert.equal(init.method, "POST");
      posts.push(JSON.parse(init.body));
    }
    const [status, body] = (isPost ? second : first)(String(url), init);
    return new Response(body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body), { status });
  };
}

async function quietly(work) {
  const realError = console.error;
  console.error = () => {};
  try {
    return await work();
  } finally {
    console.error = realError;
  }
}

function edition(hiveId, isbns = [ISBN], extra = {}) {
  return {
    title: `Edition ${hiveId}`,
    identifiers: [{ issuer: "bookhive.buzz", value: hiveId }, ...isbns.map((value) => ({ issuer: "isbn13", value }))],
    contributors: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    ...extra,
  };
}

beforeEach(() => {
  posts = [];
});

test("the first method's 200 makes no POST, for either question", async () => {
  doors(() => [200, { bookIdentifiers: { hiveId: BOOK.id, isbn13: ISBN } }]);
  assert.equal((await catalog(request(`isbn13=${ISBN}`))).status, 200);
  doors(() => [200, { books: [BOOK] }]);
  assert.equal((await catalog(request(`id=${BOOK.id}`))).status, 200);
  assert.equal(posts.length, 0);
  assert.ok(asked.every((url) => !url.endsWith(EDITIONS)), asked.join(" "));
});

test("a miss makes no POST and answers 404 with the echo", async () => {
  const cases = [
    [`isbn13=${ISBN}`, [404, { error: "NotFound", message: "Book not found" }], { isbn13: ISBN }],
    [`id=${BOOK.id}`, [200, { books: [] }], { id: BOOK.id }],
  ];
  for (const [query, reply, echo] of cases) {
    doors(() => reply);
    const response = await catalog(request(query));
    assert.equal(response.status, 404, query);
    assertUncached(response);
    assert.deepEqual(await response.json(), { error: "NotFound", asked: echo });
  }
  assert.equal(posts.length, 0);
});

test("401, 403, 408, 425, 429 and the 5xx but 500 and 501 make no POST and answer 502, for either question", async () => {
  await quietly(async () => {
    for (const status of [401, 403, 408, 425, 429, 502, 503, 504, 520, 599]) {
      for (const query of [`isbn13=${ISBN}`, `id=${BOOK.id}`]) {
        doors(() => [status, { error: "Whatever" }]);
        const response = await catalog(request(query));
        assert.equal(response.status, 502, `${status} ${query}`);
        assertUncached(response);
        assert.deepEqual(await response.json(), { error: "Upstream" });
      }
    }
  });
  assert.equal(posts.length, 0);
});

test("a timeout or a network error makes no POST and answers 502", async () => {
  await quietly(async () => {
    for (const failure of [new DOMException("The operation timed out.", "TimeoutError"), new TypeError("fetch failed")]) {
      for (const query of [`isbn13=${ISBN}`, `id=${BOOK.id}`]) {
        doors(() => { throw failure; });
        const response = await catalog(request(query));
        assert.equal(response.status, 502, `${failure.name} ${query}`);
        assertUncached(response);
        assert.deepEqual(await response.json(), { error: "Upstream" });
      }
    }
  });
  assert.equal(posts.length, 0);
});

test("a method gone or changed makes exactly one POST, with the pair asked", async () => {
  const changed = [
    [501, { error: "MethodNotImplemented", message: "Method Not Implemented" }],
    [404, { message: "Not Found" }],
    [404, { error: "SomethingElse" }],
    [400, { error: "InvalidQuery" }],
    [404, "<html>Not Found</html>"],
    [404, "Not Found"],
    [404],
    [400],
    [400, { error: "InvalidRequest", message: "x", "net.kelinci.atcute.issues": [] }],
    [410, { error: "Gone" }],
    [500, { error: "InternalServerError" }],
    [200, "not json"],
  ];
  const isbnOnly = [
    [200, { somethingNew: true }],
    [200, {}],
    [200, { bookIdentifiers: {} }],
    [200, { bookIdentifiers: [] }],
    [200, { bookIdentifiers: { hiveId: 5 } }],
    [200, { bookIdentifiers: { hiveId: {} } }],
    [200, { bookIdentifiers: { hiveId: "bk_none" } }],
    [200, { bookIdentifiers: { hiveId: "not an id" } }],
  ];
  const idOnly = [
    [200, { notBooks: [] }],
    [404, { error: "NotFound" }],
    [200, { books: [OTHER] }],
    [200, { books: [null] }],
    [200, { books: [{ ...BOOK, title: {} }] }],
    [200, { books: [{ ...BOOK, title: "" }] }],
  ];
  for (const reply of [...changed, ...isbnOnly]) {
    posts = [];
    doors(() => reply, () => [200, { items: [edition(BOOK.id)], hasMore: false }]);
    const response = await catalog(request(`isbn13=${ISBN}`));
    assert.equal(response.status, 200, JSON.stringify(reply));
    assert.deepEqual(posts, [{ identifiers: [{ issuer: "isbn13", value: ISBN }], limit: 10 }]);
  }
  for (const reply of [...changed, ...idOnly]) {
    posts = [];
    doors(() => reply, () => [200, { items: [edition(BOOK.id)], hasMore: false }]);
    const response = await catalog(request(`id=${BOOK.id}`));
    assert.equal(response.status, 200, JSON.stringify(reply));
    assert.deepEqual(posts, [{ identifiers: [{ issuer: "bookhive.buzz", value: BOOK.id }], limit: 5 }]);
  }
  assert.ok(asked.filter((url) => url.endsWith(EDITIONS)).every((url) => url === `https://bookhive.buzz/xrpc/${EDITIONS}`));
});

test("the first method keeps its 10 s limit and the POST is given 4 s", async () => {
  const realTimeout = AbortSignal.timeout;
  const limits = [];
  AbortSignal.timeout = (ms) => {
    limits.push(ms);
    return realTimeout.call(AbortSignal, ms);
  };
  try {
    doors(() => [501, { error: "MethodNotImplemented" }], () => [200, { items: [edition(BOOK.id)], hasMore: false }]);
    await catalog(request(`isbn13=${ISBN}`));
    assert.deepEqual(limits, [10000, 4000]);
    limits.length = 0;
    doors(() => [200, { books: [BOOK] }]);
    await catalog(request(`id=${BOOK.id}`));
    assert.deepEqual(limits, [10000]);
  } finally {
    AbortSignal.timeout = realTimeout;
  }
});

test("an ISBN fallback with one catalogue id answers 200 with the echo and via", async () => {
  doors(() => [501, {}], () => [200, {
    items: [edition(BOOK.id, [ISBN, "9780000000002"]), edition(BOOK.id), edition(OTHER.id, ["9780000000019"])],
    hasMore: false,
  }]);
  const response = await catalog(request(`isbn13=${ISBN}`));
  assert.equal(response.status, 200);
  assertUncached(response);
  assert.deepEqual(await response.json(), { hiveId: BOOK.id, asked: { isbn13: ISBN }, via: "editions" });
});

test("an ISBN fallback with two catalogue ids is 502 Unconfirmed, ambiguous, with both ids and the echo", async () => {
  doors(() => [501, {}], () => [200, { items: [edition(BOOK.id), edition(OTHER.id)], hasMore: false }]);
  const response = await catalog(request(`isbn13=${ISBN}`));
  assert.equal(response.status, 502);
  assertUncached(response);
  assert.deepEqual(await response.json(), {
    error: "Unconfirmed",
    reason: "ambiguous",
    hiveIds: [BOOK.id, OTHER.id],
    asked: { isbn13: ISBN },
    via: "editions",
  });
});

test("an ISBN fallback with nothing, only another ISBN, or no catalogue id is 502 Unconfirmed, none", async () => {
  const noId = { ...edition(BOOK.id), identifiers: [{ issuer: "isbn13", value: ISBN }, { issuer: "goodreads.com", value: "1" }] };
  for (const items of [[], [edition(OTHER.id, ["9780000000019"])], [noId]]) {
    doors(() => [501, {}], () => [200, { items, hasMore: false }]);
    const response = await catalog(request(`isbn13=${ISBN}`));
    assert.equal(response.status, 502);
    assertUncached(response);
    assert.deepEqual(await response.json(), {
      error: "Unconfirmed",
      reason: "none",
      hiveIds: [],
      asked: { isbn13: ISBN },
      via: "editions",
    });
  }
});

test("an id fallback answers in today's shape: cover null, no genres, a language name, the echo", async () => {
  const item = edition(BOOK.id, [ISBN, "9780000000002"], {
    title: "Um Livro",
    identifiers: [
      { issuer: "bookhive.buzz", value: BOOK.id, url: `https://bookhive.buzz/books/${BOOK.id}` },
      { issuer: "goodreads.com", value: "123" },
      { issuer: "isbn13", value: ISBN },
      { issuer: "isbn13", value: "9780000000002" },
    ],
    contributors: [
      { displayName: "Uma Autora", role: "A01" },
      { displayName: "A Secondary Author" },
      { displayName: "A Translator", role: "B06" },
    ],
    coverUrl: `https://bookhive.buzz/images/books/${BOOK.id}`,
    language: "pt",
    publishedDate: "2019",
    pages: 240,
    publisher: { name: "Uma Editora" },
    description: "Not passed on.",
  });
  doors(() => [501, {}], () => [200, { items: [edition(OTHER.id), item], hasMore: false }]);
  const response = await catalog(request(`id=${BOOK.id}`));
  assert.equal(response.status, 200);
  assertUncached(response);
  assert.deepEqual(await response.json(), {
    hiveId: BOOK.id,
    title: "Um Livro",
    authors: "Uma Autora, A Secondary Author",
    cover: null,
    year: 2019,
    pages: 240,
    genres: [],
    language: "Portuguese",
    publisher: "Uma Editora",
    identifiers: { isbn13: ISBN, isbn10: null, goodreadsId: "123" },
    asked: { id: BOOK.id },
    via: "editions",
  });
});

test("an id fallback's missing fields are null, and a tag outside BookHive's table is null", async () => {
  for (const [language, name] of [["eo", null], ["zh-Hans", "Chinese Simplified"], [undefined, null]]) {
    const item = { title: "Bare", identifiers: [{ issuer: "bookhive.buzz", value: BOOK.id }], contributors: [], createdAt: "2026-01-01T00:00:00Z" };
    if (language) item.language = language;
    doors(() => [404, { message: "Not Found" }], () => [200, { items: [item], hasMore: false }]);
    const response = await catalog(request(`id=${BOOK.id}`));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      hiveId: BOOK.id,
      title: "Bare",
      authors: "",
      cover: null,
      year: null,
      pages: null,
      genres: [],
      language: name,
      publisher: null,
      identifiers: { isbn13: null, isbn10: null, goodreadsId: null },
      asked: { id: BOOK.id },
      via: "editions",
    });
  }
});

test("an id fallback holding only another book, or nothing, is 502 Unconfirmed, never that book", async () => {
  for (const items of [[edition(OTHER.id)], []]) {
    doors(() => [501, {}], () => [200, { items, hasMore: false }]);
    const response = await catalog(request(`id=${BOOK.id}`));
    assert.equal(response.status, 502);
    assertUncached(response);
    assert.deepEqual(await response.json(), {
      error: "Unconfirmed",
      reason: "none",
      hiveIds: [],
      asked: { id: BOOK.id },
      via: "editions",
    });
  }
});

test("when the second door fails too, the answer is today's 502, never a 404 or Unconfirmed", async () => {
  const failures = [
    () => [500, { error: "InternalServerError" }],
    () => [429, { error: "RateLimitExceeded" }],
    () => [404, { error: "NotFound" }],
    () => [200, "not json"],
    () => [200, { results: [] }],
    () => { throw new DOMException("The operation timed out.", "TimeoutError"); },
  ];
  await quietly(async () => {
    for (const second of failures) {
      for (const query of [`isbn13=${ISBN}`, `id=${BOOK.id}`]) {
        doors(() => [501, {}], second);
        const response = await catalog(request(query));
        assert.equal(response.status, 502, query);
        assertUncached(response);
        assert.deepEqual(await response.json(), { error: "Upstream" });
      }
    }
  });
});

test("a first-door ISBN answer says whether its ISBNs agree with the one asked, and is used either way", async () => {
  const cases = [
    [{ isbn13: ISBN }, true],
    [{ isbn10: ISBN10 }, true],
    [{ isbn13: "9780000000002", isbn10: ISBN10 }, true],
    [{ isbn10: ISBN }, true],
    [{ isbn13: "9780000000002", isbn10: "0000000000" }, false],
    [{}, null],
  ];
  for (const [given, agree] of cases) {
    doors(() => [200, { bookIdentifiers: { hiveId: BOOK.id, ...given } }]);
    const response = await catalog(request(`isbn13=${ISBN}`));
    assert.equal(response.status, 200, JSON.stringify(given));
    assertUncached(response);
    const body = await response.json();
    assert.equal(body.hiveId, BOOK.id);
    assert.deepEqual(body.asked, { isbn13: ISBN });
    assert.equal(body.identifiersAgree ?? null, agree, JSON.stringify(given));
    assert.equal("via" in body, false);
  }
  assert.equal(posts.length, 0);
});

test("without the key nothing is fetched, for either question", async () => {
  doors(() => { throw new Error("BookHive should not be asked"); });
  for (const query of [`isbn13=${ISBN}`, `id=${BOOK.id}`]) {
    const response = await catalog(request(query, "wrong-key"));
    assert.equal(response.status, 403);
    assertUncached(response);
  }
  assert.deepEqual(asked, []);
});

test("an ISBN fallback with more than one page, or one item naming two catalogue ids, is ambiguous", async () => {
  const twoIds = edition(BOOK.id);
  twoIds.identifiers.push({ issuer: "bookhive.buzz", value: OTHER.id });
  for (const [results, hiveIds] of [
    [{ items: [edition(BOOK.id)], hasMore: true }, [BOOK.id]],
    [{ items: [edition(BOOK.id)] }, [BOOK.id]],
    [{ items: [twoIds], hasMore: false }, [BOOK.id, OTHER.id]],
  ]) {
    doors(() => [501, {}], () => [200, results]);
    const response = await catalog(request(`isbn13=${ISBN}`));
    assert.equal(response.status, 502);
    assertUncached(response);
    assert.deepEqual(await response.json(), {
      error: "Unconfirmed",
      reason: "ambiguous",
      hiveIds,
      asked: { isbn13: ISBN },
      via: "editions",
    });
  }
});

test("junk items from the second door give none, for either question", async () => {
  for (const query of [`isbn13=${ISBN}`, `id=${BOOK.id}`]) {
    doors(() => [501, {}], () => [200, { items: [null, 5, { identifiers: "x" }], hasMore: false }]);
    const response = await catalog(request(query));
    assert.equal(response.status, 502);
    const body = await response.json();
    assert.equal(body.error, "Unconfirmed");
    assert.equal(body.reason, "none");
    assert.deepEqual(body.hiveIds, []);
  }
});

test("a second-door year outside 1000 to 9999 and pages of 0 are null", async () => {
  for (const [publishedDate, pages] of [["0000-01", 0], ["999", -3], ["10000", 1.5]]) {
    const item = { ...edition(BOOK.id), publishedDate, pages };
    doors(() => [501, {}], () => [200, { items: [item], hasMore: false }]);
    const response = await catalog(request(`id=${BOOK.id}`));
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.year, null, publishedDate);
    assert.equal(body.pages, null, String(pages));
  }
});
