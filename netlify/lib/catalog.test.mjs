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

test("a BookHive answer holding only another book is 404 with the id asked, not that book", async () => {
  bookhive(() => [200, { books: [OTHER] }]);
  const response = await catalog(request(`id=${BOOK.id}`));
  assert.equal(response.status, 404);
  assertUncached(response);
  assert.deepEqual(await response.json(), { error: "NotFound", asked: { id: BOOK.id } });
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
  bookhive(() => [404]);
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
