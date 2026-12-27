// node --test netlify/lib/blob.test.mjs
// The shared blob fetch: one checked redirect, a counted size limit, the CID verified. Nothing here touches the
// network: fetch and the DNS lookup are fakes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fetchBlob, cidDigest, OUTBOUND_USER_AGENT, BLOB_MAX_BYTES } from "./safe.mjs";

const DID = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const PDS = "https://pds.example";
const PNG = new Set(["image/png", "image/jpeg"]);

/** The CIDv1 (raw, sha2-256, base32) of `bytes`, as blobs are addressed. */
function cidOf(bytes, { version = 1, codec = 0x55 } = {}) {
  const digest = createHash("sha256").update(bytes).digest();
  const raw = Uint8Array.from([version, codec, 0x12, 0x20, ...digest]);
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

/** DNS answers by host; anything else resolves to a public address. */
function resolver(answers = {}) {
  return async (host) => (answers[host] ?? ["93.184.216.34"]).map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
}

/** A fake fetch: `routes(url)` gives a Response; calls are recorded. Redirect handling and the abort signal behave as
 *  Node's fetch does: with redirect "error" a 3xx throws, and an aborted signal rejects. */
function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (options.signal?.aborted) throw options.signal.reason;
    const response = await routes(String(url), options);
    if (options.redirect === "error" && response.status >= 300 && response.status < 400) throw new TypeError("redirect");
    return response;
  };
  fn.calls = calls;
  return fn;
}

const picture = Buffer.from("not really a png, but bytes all the same");
const CID = cidOf(picture);
const ok = (bytes = picture, type = "image/png", headers = {}) => new Response(bytes, { status: 200, headers: { "content-type": type, ...headers } });
const redirect = (location, status = 307) => new Response(null, { status, headers: location ? { location } : {} });

test("a blob straight from its server is returned with its type, after its bytes match the CID", async () => {
  const fetch = fakeFetch(() => ok());
  const result = await fetchBlob(PDS, DID, CID, { types: PNG, fetch, resolve: resolver() });
  assert.equal(result.ok, true);
  assert.equal(result.type, "image/png");
  assert.deepEqual(Buffer.from(result.bytes), picture);
  assert.equal(fetch.calls.length, 1);
  assert.ok(fetch.calls[0].url.startsWith(`${PDS}/xrpc/com.atproto.sync.getBlob?did=did%3Aplc%3A`));
  assert.equal(fetch.calls[0].options.redirect, "manual");
  assert.equal(fetch.calls[0].options.headers["User-Agent"], OUTBOUND_USER_AGENT);
});

test("one redirect to a public https host is followed, as a new request with no headers carried over", async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    const fetch = fakeFetch((url) => (url.startsWith(PDS) ? redirect("https://storage.example/blocks/x?sig=1", status) : ok()));
    const result = await fetchBlob(PDS, DID, CID, { types: PNG, fetch, resolve: resolver() });
    assert.equal(result.ok, true, String(status));
    assert.equal(fetch.calls.length, 2);
    const second = fetch.calls[1];
    assert.equal(second.url, "https://storage.example/blocks/x?sig=1");
    assert.equal(second.options.redirect, "error");
    // Only the site's own User-Agent: nothing of the first request or answer.
    assert.deepEqual(Object.keys(second.options.headers), ["User-Agent"]);
    assert.equal(second.options.signal, fetch.calls[0].options.signal, "one deadline across both");
  }
});

test("a relative Location resolves against the request", async () => {
  const fetch = fakeFetch((url) => (url.includes("getBlob") ? redirect("/blob/abc") : ok()));
  const result = await fetchBlob(PDS, DID, CID, { types: PNG, fetch, resolve: resolver() });
  assert.equal(result.ok, true);
  assert.equal(fetch.calls[1].url, "https://pds.example/blob/abc");
});

test("redirects the rules refuse are never fetched", async () => {
  const refused = {
    "http://storage.example/x": {},
    "https://93.184.216.34/x": {},
    "https://[::1]/x": {},
    "https://loopback.example/x": { "loopback.example": ["127.0.0.1"] },
    "https://metadata.example/x": { "metadata.example": ["169.254.169.254"] },
    "https://private.example/x": { "private.example": ["10.1.2.3"] },
    "https://mixed.example/x": { "mixed.example": ["93.184.216.34", "10.0.0.1"] },
    "https://storage.example:8443/x": {},
    "https://user:pass@storage.example/x": {},
    "https://resenha.ink/img/did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/x": {},
    "https://www.resenha.ink/x": {},
    "https://resenha.netlify.app/x": {},
    "https://preview--resenha.netlify.app/x": {},
    "https://this-site.example/x": {},
    "ftp://storage.example/x": {},
  };
  for (const [location, answers] of Object.entries(refused)) {
    const fetch = fakeFetch((url) => (url.startsWith(PDS) ? redirect(location) : ok()));
    const result = await fetchBlob(PDS, DID, CID, { types: PNG, fetch, resolve: resolver(answers), requestHost: "this-site.example" });
    assert.deepEqual(result, { ok: false, reason: "unsafe" }, location);
    assert.equal(fetch.calls.length, 1, location);
  }
});

test("a second redirect is refused, and nothing past it is fetched", async () => {
  const fetch = fakeFetch((url) => (url.startsWith(PDS) ? redirect("https://storage.example/one") : redirect("https://storage.example/two")));
  const result = await fetchBlob(PDS, DID, CID, { types: PNG, fetch, resolve: resolver() });
  assert.equal(result.ok, false);
  assert.equal(fetch.calls.length, 2);
});

test("a redirect without a Location is a refusal", async () => {
  const fetch = fakeFetch(() => redirect(null));
  assert.deepEqual(await fetchBlob(PDS, DID, CID, { types: PNG, fetch, resolve: resolver() }), { ok: false, reason: "status" });
});

test("a server that isn't a public https host isn't asked at all", async () => {
  const fetch = fakeFetch(() => ok());
  for (const pds of ["http://pds.example", "https://10.0.0.1", "https://pds.example:444"]) {
    assert.deepEqual(await fetchBlob(pds, DID, CID, { fetch, resolve: resolver() }), { ok: false, reason: "unsafe" }, pds);
  }
  assert.deepEqual(await fetchBlob(PDS, DID, CID, { fetch, resolve: resolver({ "pds.example": ["192.168.1.2"] }) }), { ok: false, reason: "unsafe" });
  assert.equal(fetch.calls.length, 0);
});

test("a body over the limit with no Content-Length is cut off while it's read", async () => {
  let pulled = 0;
  const endless = new ReadableStream({
    pull(controller) {
      pulled += 1;
      controller.enqueue(new Uint8Array(64 * 1024));
    },
  });
  const fetch = fakeFetch(() => new Response(endless, { status: 200, headers: { "content-type": "image/png" } }));
  const result = await fetchBlob(PDS, DID, CID, { types: PNG, maxBytes: 1024 * 1024, fetch, resolve: resolver() });
  assert.deepEqual(result, { ok: false, reason: "size" });
  assert.ok(pulled < 40, `read ${pulled} chunks`);
});

test("a Content-Length over the limit is refused before reading", async () => {
  const fetch = fakeFetch(() => ok(picture, "image/png", { "content-length": String(BLOB_MAX_BYTES + 1) }));
  assert.deepEqual(await fetchBlob(PDS, DID, CID, { types: PNG, fetch, resolve: resolver() }), { ok: false, reason: "size" });
});

test("a body slower than the deadline fails in time", async () => {
  const slow = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(10));
      // Never closes.
    },
  });
  const fetch = fakeFetch(() => new Response(slow, { status: 200, headers: { "content-type": "image/png" } }));
  const started = Date.now();
  const result = await fetchBlob(PDS, DID, CID, { types: PNG, deadline: 100, fetch, resolve: resolver() });
  assert.deepEqual(result, { ok: false, reason: "failed" });
  assert.ok(Date.now() - started < 2000);
});

test("a server slower than the deadline fails in time", async () => {
  const fetch = fakeFetch((url, options) => new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason))));
  assert.deepEqual(await fetchBlob(PDS, DID, CID, { deadline: 50, fetch, resolve: resolver() }), { ok: false, reason: "failed" });
});

test("HTML and SVG are refused as pictures, after a redirect too", async () => {
  for (const type of ["text/html", "image/svg+xml", "application/octet-stream", ""]) {
    const fetch = fakeFetch((url) => (url.startsWith(PDS) ? redirect("https://storage.example/x") : ok(picture, type)));
    assert.deepEqual(await fetchBlob(PDS, DID, CID, { types: PNG, fetch, resolve: resolver() }), { ok: false, reason: "type" }, type);
  }
});

test("bytes that don't match the CID are refused", async () => {
  const fetch = fakeFetch(() => ok(Buffer.from("other bytes")));
  assert.deepEqual(await fetchBlob(PDS, DID, CID, { types: PNG, fetch, resolve: resolver() }), { ok: false, reason: "cid" });
});

test("a server that says no is a refusal", async () => {
  const fetch = fakeFetch(() => new Response("{\"error\":\"BlobNotFound\"}", { status: 400 }));
  assert.deepEqual(await fetchBlob(PDS, DID, CID, { fetch, resolve: resolver() }), { ok: false, reason: "status" });
});

test("only CIDv1, raw, sha2-256 in base32 can be checked; other forms are refused without a fetch", async () => {
  assert.ok(cidDigest(CID));
  assert.deepEqual(Buffer.from(cidDigest(CID)), createHash("sha256").update(picture).digest());
  // A real blob CID, as Bluesky's hosts store them (bafkrei…).
  assert.equal(cidDigest("bafkreibuteamrdd2jx6x2tv2m5zzyvfpzsa37cs34org3lm75cblhiru4y").length, 32);
  const others = [
    "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG", // CIDv0
    cidOf(picture, { codec: 0x71 }), // dag-cbor, as records are (bafyrei…)
    cidOf(picture, { version: 2 }),
    CID.toUpperCase(),
    CID.slice(0, -2),
    `${CID}a`,
    "b",
    "",
    null,
  ];
  const fetch = fakeFetch(() => ok());
  for (const cid of others) {
    assert.equal(cidDigest(cid), null, String(cid));
    assert.deepEqual(await fetchBlob(PDS, DID, cid, { fetch, resolve: resolver() }), { ok: false, reason: "cid" });
  }
  assert.equal(fetch.calls.length, 0);
});

test("the limit stays under Netlify's 20 MB for a streamed answer", () => {
  assert.equal(BLOB_MAX_BYTES, 15 * 1024 * 1024);
  assert.ok(BLOB_MAX_BYTES < 20 * 1000 * 1000);
});
