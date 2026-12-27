// Addresses taken from records and DID documents, which anyone can write, are checked before the site fetches them:
// only public https hosts on the standard port, never a private or internal address. Shared by the functions that
// read readers' own servers (reviews, blocks, comics). Kept outside netlify/functions, where every file is a function.

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { createHash } from "node:crypto";

/** How long any fetch of a reader-named host may take. */
export const FETCH_TIMEOUT_MS = 8000;

/** Options for a fetch of a host taken from a record: no redirects (they could lead anywhere), a time limit. */
export function safeFetchOptions(extra = {}) {
  return { redirect: "error", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), ...extra };
}

const known = new Map();

/** The origin of `url` when it's a public https host, else null. Answers are kept ten minutes per host.
 *  `resolve` replaces the DNS lookup (for tests); answers it gives aren't kept. */
export async function safeOrigin(url, { resolve } = {}) {
  const host = httpsHostOf(url);
  if (!host || !(await isPublicHost(host, { resolve }))) return null;
  return `https://${host}`;
}

/** The host of `url` when it's https on the standard port with no credentials, lowercased; else null. */
function httpsHostOf(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
  if (parsed.port && parsed.port !== "443") return null;
  return parsed.hostname.toLowerCase();
}

/** Whether a host name is a public one: not an address written out, not a local or internal name, and not resolving
 *  to a private, loopback or link-local address. `resolve` replaces the DNS lookup (for tests); its answers aren't kept. */
export async function isPublicHost(host, { resolve } = {}) {
  if (!host || host.length > 253 || isIP(host.replace(/^\[|\]$/g, ""))) return false;
  if (host === "localhost" || /\.(local|internal|localhost|lan|home|corp|intranet|flycast)$/.test(host)) return false;
  const cached = resolve ? null : known.get(host);
  if (cached && Date.now() - cached.at < 600_000) return cached.ok;
  let ok = false;
  try {
    const addresses = await (resolve ?? lookup)(host, { all: true });
    ok = addresses.length > 0 && addresses.every((a) => !isPrivate(a.address));
  } catch {
    ok = false;
  }
  if (!resolve) known.set(host, { ok, at: Date.now() });
  return ok;
}

function isPrivate(address) {
  if (isIP(address) === 4) {
    const [a, b] = address.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v6 = address.toLowerCase();
  return v6 === "::1" || v6 === "::" || v6.startsWith("fc") || v6.startsWith("fd") || v6.startsWith("fe8") || v6.startsWith("fe9")
    || v6.startsWith("fea") || v6.startsWith("feb") || v6.startsWith("::ffff:");
}

// MARK: - Blobs

/** The User-Agent of every fetch the site's functions make. The picture route refuses requests that carry it, so a
 *  host can't send the site back to itself. */
export const OUTBOUND_USER_AGENT = "resenha.ink-fetch/1";

/** Headers for an outbound fetch: the site's User-Agent, plus `extra`. */
export function outboundHeaders(extra = {}) {
  return { "User-Agent": OUTBOUND_USER_AGENT, ...extra };
}

/** The largest blob the picture route passes on. Pictures are answered as a stream, whose limit on Netlify is 20 MB
 *  (a buffered answer's is 6 MB, less for binary); this stays under it. */
export const BLOB_MAX_BYTES = 15 * 1024 * 1024;

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** Hosts a blob's redirect may never lead to: the site itself, under any of its names. */
function isSiteHost(host, requestHost) {
  return host === "resenha.ink" || host === "www.resenha.ink" || host === "netlify.app" || host.endsWith(".netlify.app")
    || (Boolean(requestHost) && host === String(requestHost).toLowerCase().replace(/:\d+$/, ""));
}

/** A blob from an account's server, by its content address, checked against that address.
 *
 *  `pds` is the account's server, already checked by the caller (it is checked again here). One redirect is followed,
 *  by hand: only a 301, 302, 303, 307 or 308 with a Location, to a public https host that isn't the site itself; the
 *  second request is a new one, refusing redirects, with none of the first one's headers. One deadline covers both
 *  requests and the reading. The body is counted as it's read and dropped past `maxBytes`, and its SHA-256 must be
 *  the digest the CID names (CIDv1, raw, sha2-256; any other form is refused).
 *
 *  Answers `{ ok: true, bytes, type }`, or `{ ok: false, reason }` with reason "cid" (not a form that can be checked,
 *  or the bytes don't match), "unsafe" (a host or redirect the rules refuse), "status" (the host said no), "type"
 *  (not one of `types`), "size" (over the limit) or "failed" (no answer in time, or a broken one). */
export async function fetchBlob(pds, did, cid, {
  maxBytes = BLOB_MAX_BYTES, deadline = FETCH_TIMEOUT_MS, types = null, requestHost = null, fetch = globalThis.fetch, resolve,
} = {}) {
  const digest = cidDigest(cid);
  if (!digest) return { ok: false, reason: "cid" };
  const origin = await safeOrigin(pds, { resolve });
  if (!origin || !String(pds).replace(/\/$/, "").startsWith(origin)) return { ok: false, reason: "unsafe" };
  const address = `${String(pds).replace(/\/$/, "")}/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(did)}&cid=${encodeURIComponent(cid)}`;
  // One deadline for both requests and the reading, cleared when done.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException("The blob took too long", "TimeoutError")), deadline);
  const signal = controller.signal;
  try {
    let response = await fetch(address, { redirect: "manual", signal, headers: outboundHeaders() });
    if (REDIRECTS.has(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (!location) return { ok: false, reason: "status" };
      let target;
      try {
        target = new URL(location, address);
      } catch {
        return { ok: false, reason: "unsafe" };
      }
      if (isSiteHost(target.hostname.toLowerCase(), requestHost)) return { ok: false, reason: "unsafe" };
      if (!(await safeOrigin(target.href, { resolve }))) return { ok: false, reason: "unsafe" };
      response = await fetch(target.href, { redirect: "error", signal, headers: outboundHeaders() });
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, reason: "status" };
    }
    const type = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (types && !types.has(type)) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, reason: "type" };
    }
    const declared = Number(response.headers.get("content-length") || 0);
    if (declared > maxBytes) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, reason: "size" };
    }
    const bytes = await readCapped(response, maxBytes, signal);
    if (!bytes) return { ok: false, reason: "size" };
    const actual = createHash("sha256").update(bytes).digest();
    if (!actual.equals(Buffer.from(digest))) return { ok: false, reason: "cid" };
    return { ok: true, bytes, type };
  } catch {
    return { ok: false, reason: "failed" };
  } finally {
    clearTimeout(timer);
  }
}

/** The whole body, or null once it passes `maxBytes`. Throws when `signal` ends the wait first. */
async function readCapped(response, maxBytes, signal) {
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const aborted = new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  aborted.catch(() => {});
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) return null;
      chunks.push(value);
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** The SHA-256 digest a blob's CID names, when it is CIDv1, raw (0x55), sha2-256 (0x12, 32 bytes), written in
 *  lowercase base32 ("b…", as blobs are: bafkrei…). Null for any other form. */
export function cidDigest(cid) {
  if (typeof cid !== "string" || cid.length < 2 || cid.length > 100 || cid[0] !== "b") return null;
  const out = [];
  let buffer = 0;
  let bits = 0;
  for (const ch of cid.slice(1)) {
    const value = BASE32.indexOf(ch);
    if (value < 0) return null;
    buffer = (buffer << 5) | value;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
    buffer &= (1 << bits) - 1;
  }
  // Leftover bits are padding: fewer than a character's worth, and zero.
  if (bits >= 5 || buffer !== 0) return null;
  const bytes = Uint8Array.from(out);
  let at = 0;
  const varint = () => {
    let value = 0;
    for (let shift = 0; shift < 28; shift += 7) {
      if (at >= bytes.length) return -1;
      const byte = bytes[at++];
      value |= (byte & 0x7f) << shift;
      if (!(byte & 0x80)) return value;
    }
    return -1;
  };
  if (varint() !== 1 || varint() !== 0x55 || varint() !== 0x12 || varint() !== 32) return null;
  if (bytes.length - at !== 32) return null;
  return bytes.slice(at);
}
