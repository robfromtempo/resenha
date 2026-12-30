// node --test netlify/lib/reviews.test.mjs
// The review pages and picture route against a fake network: cache values per answer, the recheck of a reader's
// server, the card picture, and the picture route's refusal of the site's own fetches.
// Kept outside netlify/functions, where every top-level file is a function.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import handler, { cardImage, testing } from "../functions/reviews.mjs";
import { pagesOf } from "../functions/blocks.mjs";
import { OUTBOUND_USER_AGENT } from "./safe.mjs";

const DID = "did:plc:abcdefghijklmnopqrstuvwx";
const OLD = "https://old.example";
const NEW = "https://new.example";
const PUB = `at://${DID}/site.standard.publication/self`;

function cidOf(bytes) {
  const digest = createHash("sha256").update(bytes).digest();
  const raw = Uint8Array.from([1, 0x55, 0x12, 0x20, ...digest]);
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let out = "b";
  let buffer = 0;
  let bits = 0;
  for (const byte of raw) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += alphabet[(buffer >> bits) & 31];
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0) out += alphabet[(buffer << (5 - bits)) & 31];
  return out;
}

const picture = Buffer.from("a picture's bytes");
const PICTURE = cidOf(picture);

/** The fake network: one reader whose DID document names `world.pds`, and whose records live on `world.records[host]`. */
let world;
let clock;
let calls;

beforeEach(() => {
  clock = 1_000_000;
  calls = [];
  world = {
    pds: OLD,
    records: { [OLD]: { review: true, publication: true }, [NEW]: { review: true, publication: true } },
    blobs: { [OLD]: true, [NEW]: true },
    listings: true,
    cover: null,
    // The reader's Resenha link for the review, and BookHive's answer to a search by id; none by default.
    link: null,
    hive: { books: [] },
  };
  testing.didDocuments.clear();
  testing.deps.now = () => clock;
  testing.deps.resolve = async () => [{ address: "93.184.216.34", family: 4 }];
  testing.deps.fetch = async (input, options = {}) => {
    const url = new URL(String(input));
    calls.push(url.href);
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (url.host === "plc.directory") {
      return json({ id: DID, alsoKnownAs: ["at://reader.example"], service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: world.pds }] });
    }
    if (url.host === "bookhive.buzz") {
      if (url.pathname.endsWith("searchBooks")) return json(world.hive);
      return json({}, 404);
    }
    if (url.host === "public.api.bsky.app") {
      if (url.pathname.endsWith("getProfile")) return json({ did: DID, handle: "reader.example", displayName: "Reader" });
      if (url.pathname.endsWith("resolveHandle")) return json({ did: DID });
      return json({}, 404);
    }
    const host = url.origin;
    const records = world.records[host];
    const method = url.pathname.split(".").pop();
    const collection = url.searchParams.get("collection");
    if (method === "getRecord") {
      if (collection === "site.standard.document" && records?.review) {
        return json({
          uri: `at://${DID}/site.standard.document/${url.searchParams.get("rkey")}`,
          value: { title: "A review", site: PUB, textContent: "Words.", ...(world.cover ? { coverImage: { ref: { $link: world.cover } } } : {}) },
        });
      }
      if (collection === "site.standard.publication" && records?.publication) {
        return json({ uri: PUB, value: { name: "Reviews", url: `https://resenha.ink/p/${DID}` } });
      }
      return json({ error: "RecordNotFound" }, 400);
    }
    if (method === "listRecords") {
      if (!world.listings || !records) return json({ error: "RepoDeactivated" }, 400);
      if (collection === "site.standard.publication" && records.publication) {
        return json({ records: [{ uri: PUB, value: { name: "Reviews", url: `https://resenha.ink/p/${DID}` } }] });
      }
      if (collection === "ink.resenha.bookReview" && world.link) {
        return json({ records: [{ uri: `at://${DID}/ink.resenha.bookReview/link`, value: { document: `at://${DID}/site.standard.document/3abc`, ...world.link } }] });
      }
      return json({ records: [] });
    }
    if (method === "getBlob") {
      if (!world.blobs[host]) return json({ error: "BlobNotFound" }, 400);
      return new Response(picture, { status: 200, headers: { "content-type": "image/png" } });
    }
    return json({}, 404);
  };
});

function get(path, params, headers = {}) {
  return handler(new Request(`https://resenha.ink${path}`, { headers }), { params });
}

const review = () => get(`/p/${DID}/3abc`, { did: DID, rkey: "3abc" });
const plcRequests = () => calls.filter((c) => c.startsWith("https://plc.directory/")).length;
const cdn = (response) => response.headers.get("netlify-cdn-cache-control");

test("a reader who moved server: a not-found answer reads the DID document again and builds the page once more", async () => {
  assert.equal((await review()).status, 200);
  assert.equal(plcRequests(), 1);
  // The reader moves; the old server answers as if the review were gone.
  world.pds = NEW;
  world.records[OLD] = null;
  clock += testing.RECHECK_AFTER_MS + 1000;
  calls = [];
  const response = await review();
  assert.equal(response.status, 200);
  assert.equal(plcRequests(), 1);
  const reads = calls.filter((c) => c.includes("collection=site.standard.document"));
  assert.deepEqual(reads.map((c) => new URL(c).origin), [OLD, NEW], "one build at the old server, one at the new");
});

test("a record that is really gone: one DID document read, no second build", async () => {
  await review();
  world.records[OLD].review = false;
  clock += testing.RECHECK_AFTER_MS + 1000;
  calls = [];
  const response = await review();
  assert.equal(response.status, 404);
  assert.equal(plcRequests(), 1);
  assert.equal(calls.filter((c) => c.includes("collection=site.standard.document")).length, 1);
  // A second not-found within the minute asks the directory nothing.
  calls = [];
  clock += 5000;
  assert.equal((await review()).status, 404);
  assert.equal(plcRequests(), 0);
});

test("no recheck while the DID document is younger than a minute", async () => {
  world.records[OLD].review = false;
  assert.equal((await review()).status, 404);
  assert.equal(plcRequests(), 1, "the first read only");
});

test("the publication page and the picture route recheck too", async () => {
  const publication = () => get(`/p/${DID}`, { did: DID });
  const picture = () => get(`/img/${DID}/${PICTURE}`, { did: DID, cid: PICTURE });
  assert.equal((await publication()).status, 200);
  assert.equal((await picture()).status, 200);
  world.pds = NEW;
  world.records[OLD] = null;
  world.blobs[OLD] = false;
  clock += testing.RECHECK_AFTER_MS + 1000;
  calls = [];
  assert.equal((await publication()).status, 200);
  assert.equal(plcRequests(), 1);
  // The same reading serves the picture: it's fresh, so the picture is fetched from the new server without asking again.
  calls = [];
  assert.equal((await picture()).status, 200);
  assert.equal(plcRequests(), 0);
  assert.ok(calls.some((c) => c.startsWith(`${NEW}/xrpc/com.atproto.sync.getBlob`)));
});

test("a picture whose bytes don't match its CID is not found, briefly, and doesn't recheck", async () => {
  const wrong = cidOf(Buffer.from("other"));
  await review();
  clock += testing.RECHECK_AFTER_MS + 1000;
  calls = [];
  const response = await get(`/img/${DID}/${wrong}`, { did: DID, cid: wrong });
  assert.equal(response.status, 404);
  assert.equal(cdn(response), "public, durable, s-maxage=60, stale-while-revalidate=60");
  assert.equal(plcRequests(), 0);
});

test("cache values per answer", async () => {
  const page = await review();
  assert.equal(page.status, 200);
  assert.equal(cdn(page), "public, durable, s-maxage=600, stale-while-revalidate=3600");
  assert.equal(page.headers.get("cache-control"), "public, max-age=60");
  assert.equal(page.headers.get("netlify-cache-tag"), DID);

  const publication = await get(`/p/${DID}`, { did: DID });
  assert.equal(cdn(publication), "public, durable, s-maxage=600, stale-while-revalidate=3600");
  assert.equal(publication.headers.get("netlify-cache-tag"), DID);

  const verification = await get(`/.well-known/site.standard.publication/p/${DID}`, { did: DID });
  assert.equal(await verification.text(), PUB);
  assert.equal(cdn(verification), "public, durable, s-maxage=600, stale-while-revalidate=3600");

  const friend = await get(`/friend/${DID}`, { did: DID });
  assert.equal(cdn(friend), "public, durable, s-maxage=600, stale-while-revalidate=3600");

  const redirect = await get("/@reader.example", {});
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get("location"), `/p/${DID}`);
  assert.equal(cdn(redirect), "public, durable, s-maxage=300, stale-while-revalidate=600");

  world.records[OLD].review = false;
  const missing = await review();
  assert.equal(missing.status, 404);
  assert.equal(cdn(missing), "public, durable, s-maxage=60, stale-while-revalidate=60");
  assert.equal(missing.headers.get("netlify-cache-tag"), DID);

  const notDid = await get("/p/nobody", { did: "nobody" });
  assert.equal(notDid.status, 404);
  assert.equal(cdn(notDid), "public, durable, s-maxage=60, stale-while-revalidate=60");

  // A failure the handler catches answers 502.
  const failed = await handler(new Request(`https://resenha.ink/p/${DID}`), {});
  assert.equal(failed.status, 502);
  assert.equal(cdn(failed), "public, durable, s-maxage=60, stale-while-revalidate=60");

  const image = await get(`/img/${DID}/${PICTURE}`, { did: DID, cid: PICTURE });
  assert.equal(image.status, 200);
  assert.equal(image.headers.get("content-type"), "image/png");
  assert.equal(cdn(image), "public, durable, max-age=31536000, immutable");
  assert.equal(image.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), picture);

  world.blobs[OLD] = false;
  const noImage = await get(`/img/${DID}/${PICTURE}`, { did: DID, cid: PICTURE });
  assert.equal(noImage.status, 404);
  assert.equal(cdn(noImage), "public, durable, s-maxage=60, stale-while-revalidate=60");
});

test("a page built with a listing that failed is kept only briefly", async () => {
  await get(`/p/${DID}`, { did: DID });
  // The publication record is still readable by getRecord, but the listing of reviews fails.
  const original = testing.deps.fetch;
  testing.deps.fetch = async (input, options) => {
    if (String(input).includes("collection=site.standard.document")) return new Response("{}", { status: 500 });
    return original(input, options);
  };
  const response = await get(`/p/${DID}`, { did: DID });
  assert.equal(response.status, 200);
  assert.equal(cdn(response), "public, durable, s-maxage=60, stale-while-revalidate=60");
});

test("the card picture is the site's picture route, absolute, with the DID unescaped", async () => {
  world.cover = PICTURE;
  const html = await (await review()).text();
  const expected = `https://resenha.ink/img/${DID}/${PICTURE}`;
  assert.ok(html.includes(`<meta property="og:image" content="${expected}">`), "og:image");
  assert.ok(html.includes(`<meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">`));
  assert.ok(html.includes(`<img class="card-image" src="${expected}" alt="">`), "the page's own card image");
  assert.ok(!html.includes("com.atproto.sync.getBlob"), "never the reader's server");
  assert.equal(cardImage("did:web:reader.example.com", PICTURE), `https://resenha.ink/img/did:web:reader.example.com/${PICTURE}`);
  assert.equal(cardImage(DID, "../x"), null);
  assert.equal(cardImage("did:plc:../../x", PICTURE), null);
});

test("the picture route refuses the site's own User-Agent, uncached, and serves the image CDN", async () => {
  calls = [];
  const own = await get(`/img/${DID}/${PICTURE}`, { did: DID, cid: PICTURE }, { "User-Agent": OUTBOUND_USER_AGENT });
  assert.equal(own.status, 404);
  assert.equal(cdn(own), "no-store");
  assert.equal(own.headers.get("cache-control"), "no-store");
  assert.equal(calls.length, 0);
  const cdnFetch = await get(`/img/${DID}/${PICTURE}`, { did: DID, cid: PICTURE }, { "User-Agent": "Netlify Image CDN" });
  assert.equal(cdnFetch.status, 200);
});

test("every outbound fetch carries the site's User-Agent", async () => {
  const seen = [];
  const original = testing.deps.fetch;
  testing.deps.fetch = async (input, options = {}) => {
    seen.push(options.headers?.["User-Agent"]);
    return original(input, options);
  };
  await review();
  await get(`/img/${DID}/${PICTURE}`, { did: DID, cid: PICTURE });
  assert.ok(seen.length > 3);
  assert.ok(seen.every((ua) => ua === OUTBOUND_USER_AGENT), JSON.stringify(seen));
});

test("a long review's pages come through the checked blob fetch; a failure marks the page", async () => {
  const pages = [{ blocks: [{ block: { $type: "pub.leaflet.blocks.text", plaintext: "Hello" } }] }];
  const bytes = Buffer.from(JSON.stringify(pages));
  const cid = cidOf(bytes);
  const content = { $type: "pub.leaflet.content", blobPages: { ref: { $link: cid } }, pages: [] };
  const resolve = async () => [{ address: "93.184.216.34", family: 4 }];
  const redirecting = async (url) => (String(url).startsWith(OLD)
    ? new Response(null, { status: 307, headers: { location: "https://storage.example/pages" } })
    : new Response(bytes, { status: 200, headers: { "content-type": "application/json" } }));
  const report = {};
  assert.deepEqual(await pagesOf(content, OLD, DID, { fetch: redirecting, resolve, report }), pages);
  assert.equal(report.degraded, undefined);

  const wrong = async () => new Response(Buffer.from("[]"), { status: 200, headers: { "content-type": "application/json" } });
  const failed = {};
  assert.deepEqual(await pagesOf(content, OLD, DID, { fetch: wrong, resolve, report: failed }), []);
  assert.equal(failed.degraded, true);

  const toSite = async () => new Response(null, { status: 302, headers: { location: `https://resenha.ink/img/${DID}/${cid}` } });
  const refused = {};
  assert.deepEqual(await pagesOf(content, OLD, DID, { fetch: toSite, resolve, report: refused }), []);
  assert.equal(refused.degraded, true);
});

test("the review page shows only the book asked from BookHive's answer, never its first result", async () => {
  const titleOf = (html) => html.match(/<h2 class="book-title">([^<]*)<\/h2>/)?.[1] ?? null;
  world.link = { hiveId: "bk_asked", bookRef: { title: "The Title In The Link", authors: "An Author" } };
  world.hive = { books: [{ id: "bk_other", title: "Another Book", authors: "Someone Else" }, { id: "bk_asked", title: "The Book Asked", authors: "An Author" }] };
  assert.equal(titleOf(await (await review()).text()), "The Book Asked");
  assert.ok(calls.some((c) => c.startsWith("https://bookhive.buzz/xrpc/buzz.bookhive.searchBooks?id=bk_asked")));

  // An answer holding only another book: the link's own reference names it.
  world.hive = { books: [{ id: "bk_other", title: "Another Book", authors: "Someone Else" }] };
  assert.equal(titleOf(await (await review()).text()), "The Title In The Link");

  // A malformed answer, with no list of books: the same.
  world.hive = { book: { id: "bk_asked", title: "The Book Asked" } };
  assert.equal(titleOf(await (await review()).text()), "The Title In The Link");
});
