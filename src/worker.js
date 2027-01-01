import { DurableObject } from "cloudflare:workers";
import { recordEvent } from "./newrelic.js";

// Upstream region: "lviv" unless the worker's environment sets FEED
// (wrangler.toml deploys a second worker with "loda", the oblast's buses).
const feedName = (env) => env.FEED ?? "lviv";
const feedUrl = (env, file) => `https://track.ua-gis.com/gtfs/${feedName(env)}/${file}`;
const STATIC_CRON = "0 2 * * *";
const STATIC_LATEST_KEY = "static/_latest.json";
const MAX_RETRIES = 5;
const BASE_DELAY_MS = 200;
const POLL_INTERVAL_MS = 10_000;
const POLLS_PER_CRON = 6;
const OFF_HOURS_INTERVAL_MS = 60_000;
const STALE_FEED_THRESHOLD_SECS = 300;
const PUT_MAX_RETRIES = 3;
const LIST_MAX_RETRIES = 3;
// A hung upstream must not stall the whole cron fire: each feed attempt has
// to finish well inside the 10s poll interval.
const FEED_FETCH_TIMEOUT_MS = 5_000;
const STATIC_FETCH_TIMEOUT_MS = 60_000;

// Header timestamp of the last snapshot written by a cron fire. Module scope
// survives across fires while Cloudflare reuses the isolate (usually for
// many minutes), so the first poll of a fire can skip a snapshot identical
// to the last poll of the previous fire. Best-effort and free: a fresh
// isolate starts at null and just writes once, as before.
let lastWrittenFeedTimestamp = null;

export default {
  // Cron trigger fires every minute; Cloudflare Cron Triggers can't fire
  // faster than 1/min, so we poll every 10s (in six 10s steps per 1-minute
  // cron fire) internally. Measured feed dynamics: median gap between a
  // vehicle's distinct GTFS-RT timestamps is ~10s (p90=30s), so 10s polling
  // captures most position updates that 30s/60s polling was discarding.
  //
  // A second, once-daily cron (STATIC_CRON) archives the GTFS static feed
  // instead — see collectStatic().
  async scheduled(event, env, ctx) {
    if (event.cron === STATIC_CRON) {
      ctx.waitUntil(
        (async () => {
          await archiveStatic(env);
        })(),
      );
      return;
    }
    ctx.waitUntil(
      (async () => {
        // Shared across the six polls in this cron fire: dedupes
        // back-to-back identical snapshots and throttles Sentry noise to
        // at most one warning of each kind per fire.
        const state = { lastFeedTimestamp: lastWrittenFeedTimestamp, warnedUnavailable: false, warnedStale: false };
        // One New Relic event per fire, not per poll: six polls a minute
        // would be ~7k events a day for no extra signal.
        const outcomes = {};
        const fireStart = Date.now();
        for (let i = 0; i < POLLS_PER_CRON; i++) {
          const start = Date.now();
          const outcome = await collect(env, state);
          outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
          lastWrittenFeedTimestamp = state.lastFeedTimestamp;
          if (i < POLLS_PER_CRON - 1) {
            const elapsed = Date.now() - start;
            await new Promise((r) => setTimeout(r, Math.max(0, POLL_INTERVAL_MS - elapsed)));
          }
        }
        if (outcomes.off_hours === POLLS_PER_CRON) return;
        await recordFire(env, { outcomes, state, startedAt: fireStart });
      })(),
    );
  },

  // Manual trigger (for testing): curl https://your-worker.workers.dev/
  async fetch(request, env) {
    try {
      return await handleFetch(request, env);
    } catch (err) {
      // R2 binding errors carry no usable JS stack, so the path tag is the
      // only way to tell which endpoint failed once it reaches Sentry.
      let path = "unknown";
      try {
        path = new URL(request.url).pathname;
      } catch {
        // malformed URL; keep the placeholder
      }
      await captureToSentry(env, err, { tags: { handler: "fetch", path } });
      return new Response("error", { status: 500 });
    }
  },
};

async function recordFire(env, { outcomes, state, startedAt }) {
  await recordEvent(env, "GtfsCollectorFire", {
    feed: feedName(env),
    polls: POLLS_PER_CRON,
    written: outcomes.written ?? 0,
    deduped: outcomes.deduped ?? 0,
    fetchFailed: outcomes.fetch_failed ?? 0,
    errors: outcomes.error ?? 0,
    feedFailure: state.feedFailure ?? null,
    feedAgeSec: state.feedAgeSecs ?? null,
    bytes: state.bytes ?? null,
    durationMs: Date.now() - startedAt,
  });
}

async function archiveStatic(env) {
  const start = Date.now();
  const outcome = await collectStatic(env);
  await recordEvent(env, "GtfsCollectorStatic", { feed: feedName(env), ...outcome, durationMs: Date.now() - start });
}

async function handleFetch(request, env) {
  const url = new URL(request.url);

  if (url.pathname === "/health") {
    // Starts the alarm chain after the first deploy, and again if it ever stops.
    if (env.POLLER) await env.POLLER.get(env.POLLER.idFromName("main")).kick();

    const now = new Date();
    const today = now.toISOString().slice(0, 10);
    const latest = await findLatestObject(env, today, now);
    const ageSecs = latest ? Math.round((now - latest.uploaded) / 1000) : null;

    // Fresh uploads alone don't prove fresh data: if upstream freezes, the
    // first poll of every cron fire still writes a snapshot (dedup is
    // per-fire), so also check the feed's own header timestamp.
    const head = latest ? await env.BUCKET.head(latest.key) : null;
    const feedTs = parseInt(head?.customMetadata?.feedTimestamp ?? "", 10);
    const feedAgeSecs = Number.isFinite(feedTs) ? Math.round(now / 1000 - feedTs) : null;

    const hour = kyivHour(now);
    const offHours = hour >= 0 && hour < 4;
    let status = "ok";
    if (!offHours) {
      if (ageSecs === null || ageSecs > 180) status = "stale";
      else if (feedAgeSecs !== null && feedAgeSecs > STALE_FEED_THRESHOLD_SECS) status = "feed_stale";
    }

    return Response.json(
      {
        status,
        last_upload: latest?.uploaded ?? null,
        age_seconds: ageSecs,
        feed_age_seconds: feedAgeSecs,
        off_hours: offHours,
      },
      { status: status === "ok" ? 200 : 503 },
    );
  }

  if (url.pathname === "/latest") {
    const now = new Date();
    const today = now.toISOString().slice(0, 10);
    const latest = await findLatestObject(env, today, now);
    if (!latest) return Response.json({ error: "no snapshots found for today" }, { status: 404 });

    if (url.searchParams.has("raw")) {
      const obj = await env.BUCKET.get(latest.key);
      if (!obj) return new Response("not found", { status: 404 });
      return new Response(obj.body, {
        headers: { "Content-Type": obj.httpMetadata?.contentType || "application/x-protobuf" },
      });
    }

    const head = await env.BUCKET.head(latest.key);
    return Response.json({
      key: latest.key,
      size: head?.size ?? latest.size,
      uploaded: head?.uploaded ?? latest.uploaded,
      age_seconds: Math.round((now - latest.uploaded) / 1000),
      ...(head?.customMetadata ?? {}),
    });
  }

  const date = url.searchParams.get("date");

  if (url.pathname === "/stats") {
    return Response.json(await computeStats(env, date));
  }

  if (url.pathname === "/static/latest") {
    const obj = await env.BUCKET.get(STATIC_LATEST_KEY);
    if (!obj) return Response.json({ error: "no static snapshot recorded yet" }, { status: 404 });
    return new Response(obj.body, { headers: { "Content-Type": "application/json" } });
  }

  if (url.pathname === "/static/list") {
    const limitParam = parseInt(url.searchParams.get("limit") || "100", 10);
    const limit = Number.isFinite(limitParam) ? Math.min(Math.max(limitParam, 1), 1000) : 100;
    const cursor = url.searchParams.get("cursor") || undefined;

    // customMetadata rides along on the same list call; no per-object head.
    const list = await listWithRetry(env.BUCKET, { prefix: "static/", limit, cursor, include: ["customMetadata"] });
    const snapshots = list.objects
      .filter((o) => o.key.endsWith("/static.zip"))
      .map((o) => ({
        date: o.key.split("/")[1],
        key: o.key,
        size: o.size,
        uploaded: o.uploaded,
        etag: o.customMetadata?.etag ?? "",
        lastModified: o.customMetadata?.lastModified ?? "",
      }));
    return Response.json({
      count: snapshots.length,
      snapshots,
      cursor: list.truncated ? list.cursor : null,
    });
  }

  if (url.pathname === "/list") {
    const limitParam = parseInt(url.searchParams.get("limit") || "20", 10);
    const limit = Number.isFinite(limitParam) ? Math.min(Math.max(limitParam, 1), 1000) : 20;
    const cursor = url.searchParams.get("cursor") || undefined;
    const prefix = date ? `raw/${date}/` : undefined;

    const list = await listWithRetry(env.BUCKET, { prefix, limit, cursor });
    return Response.json({
      count: list.objects.length,
      keys: list.objects.map((o) => ({
        key: o.key,
        size: o.size,
        uploaded: o.uploaded,
      })),
      cursor: list.truncated ? list.cursor : null,
    });
  }

  // Browsers request these on their own (e.g. when opening /health); they
  // must not fall through to a collection and an R2 write.
  if (url.pathname === "/favicon.ico" || url.pathname === "/robots.txt") {
    return new Response("not found", { status: 404 });
  }

  // Everything below writes to R2; when ADMIN_TOKEN is set it is required
  // (Authorization: Bearer <token> or ?token=<token>).
  if (!isAuthorized(request, url, env)) {
    return new Response("unauthorized", { status: 401 });
  }

  if (url.pathname === "/static") {
    await collectStatic(env);
    return new Response("ok");
  }

  // Any other path triggers a collection (historical behavior, kept for
  // backward compatibility with existing callers).
  await collect(env, {});
  return new Response("ok");
}

function isAuthorized(request, url, env) {
  if (!env.ADMIN_TOKEN) return true;
  const header = request.headers.get("authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : url.searchParams.get("token");
  return token === env.ADMIN_TOKEN;
}

// Computed with the EU DST rule instead of Intl: the first time-zone-aware
// toLocaleString in a fresh isolate loads ICU zone data, which measured
// 16-20 ms of CPU, more than the free plan's 10 ms per invocation. Every
// cron fire calls this before anything else.
function kyivHour(date) {
  return (date.getUTCHours() + kyivUtcOffsetHours(date)) % 24;
}

// Kyiv's UTC offset (2 or 3) at a given instant. Ukraine follows the EU
// rule: UTC+3 from 01:00 UTC on the last Sunday of March until 01:00 UTC on
// the last Sunday of October. DST switches at 03:00/04:00 Kyiv, inside the
// 00:00–04:00 window when nothing is collected, so one offset per day is
// exact for every stored snapshot. If Ukraine drops DST, change this.
function kyivUtcOffsetHours(date) {
  const year = date.getUTCFullYear();
  const t = date.getTime();
  return t >= lastSundayUtc(year, 2) && t < lastSundayUtc(year, 9) ? 3 : 2;
}

// 01:00 UTC on the last Sunday of the given month (0-based).
function lastSundayUtc(year, month) {
  const lastDay = new Date(Date.UTC(year, month + 1, 0));
  return Date.UTC(year, month, lastDay.getUTCDate() - lastDay.getUTCDay(), 1);
}

// Finds the most recently uploaded object for a given day without paging
// through the whole day's keys. Objects are named with ISO timestamps, so
// they sort lexicographically in upload order; widening `startAfter`
// windows lets us find the latest object cheaply even if the feed has
// been down for a while (up to 4 hours).
async function findLatestObject(env, date, now) {
  for (const windowMin of [10, 60, 240]) {
    const startAfter = new Date(now - windowMin * 60 * 1000).toISOString();
    const list = await listWithRetry(env.BUCKET, {
      prefix: `raw/${date}/`,
      startAfter: `raw/${date}/${startAfter}`,
      // At 10s cadence, up to 6x the window (in minutes) objects can land
      // here; limit must clear that so .at(-1) is the true latest, not
      // just the last of a truncated page.
      limit: 1000,
    });
    if (list.objects.length > 0) return list.objects.at(-1);
  }
  const list = await listWithRetry(env.BUCKET, { prefix: `raw/${date}/`, limit: 1000 });
  return list.objects.at(-1) ?? null;
}

// Bounded to avoid unbounded R2 list cost on a day with tens of thousands
// of objects; a partial result is flagged via `partial` rather than eating
// unlimited subrequests.
const STATS_MAX_PAGES = 10;

async function computeStats(env, date) {
  const day = date || new Date().toISOString().slice(0, 10);
  const prefix = `raw/${day}/`;

  let cursor;
  let count = 0;
  let totalBytes = 0;
  let maxGapSecs = 0;
  let prevTs = null;
  let partial = false;
  // Snapshot count per Kyiv hour ("00:00".."23:00"); zeros make outages
  // visible. Keys must not look like integers ("04", "10"): JS orders
  // integer-like keys numerically ahead of the rest, scrambling the JSON.
  // The day's UTC offset is computed once rather than formatting a date per
  // object, which would cost real CPU time on a ~7k-object day.
  const byHour = Object.fromEntries(Array.from({ length: 24 }, (_, h) => [hourKey(h), 0]));
  const offsetHours = kyivUtcOffsetHours(new Date(`${day}T12:00:00Z`));

  for (let page = 0; page < STATS_MAX_PAGES; page++) {
    const list = await listWithRetry(env.BUCKET, { prefix, cursor, limit: 1000 });
    for (const obj of list.objects) {
      count++;
      totalBytes += obj.size;
      const ts = keyToTimestamp(obj.key);
      if (ts !== null) {
        if (Number.isFinite(offsetHours)) {
          const h = (new Date(ts).getUTCHours() + offsetHours) % 24;
          byHour[hourKey(h)]++;
        }
        if (prevTs !== null) maxGapSecs = Math.max(maxGapSecs, (ts - prevTs) / 1000);
        prevTs = ts;
      }
    }
    if (!list.truncated) break;
    cursor = list.cursor;
    partial = page === STATS_MAX_PAGES - 1;
  }

  return {
    date: day,
    count,
    total_bytes: totalBytes,
    avg_bytes: count > 0 ? Math.round(totalBytes / count) : 0,
    max_gap_seconds: Math.round(maxGapSecs),
    by_hour_kyiv: byHour,
    partial,
  };
}

function hourKey(h) {
  return `${String(h).padStart(2, "0")}:00`;
}

function keyToTimestamp(key) {
  const match = key.match(/\/([\d-]+T[\d:.]+Z)\.pb$/);
  return match ? Date.parse(match[1]) : null;
}

function isValidGtfsFeed(buf) {
  // GTFS-RT FeedMessage always starts with field 1 (header), wire type 2 → 0x0A
  return buf.byteLength > 0 && new Uint8Array(buf)[0] === 0x0a;
}

// Returns { buf, failure }: `buf` is null when every attempt failed, and
// `failure` then classifies the last attempt (`http_404` vs `http_503` vs
// `network_error` vs `invalid_body`) so a permanent feed URL change is
// distinguishable from a transient upstream blip in Sentry.
async function fetchFeed(env) {
  let failure = "unknown";
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, BASE_DELAY_MS * 2 ** attempt));
    }
    // Not AbortSignal.timeout(): its timer can't be cancelled and keeps the
    // invocation open for the full 5s, which a Durable Object is billed for.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FEED_FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(feedUrl(env, "vehicle_position"), { signal: controller.signal });
      if (!res.ok) {
        failure = `http_${res.status}`;
        continue;
      }
      const buf = await res.arrayBuffer();
      if (isValidGtfsFeed(buf)) return { buf, failure: null };
      failure = "invalid_body";
    } catch {
      // network error, timeout (abort), or body read failure
      failure = "network_error";
    } finally {
      clearTimeout(timer);
    }
  }
  return { buf: null, failure };
}

// R2 occasionally returns a transient internal error ("We encountered an
// internal error. Please try again. (10001)"); a couple of retries turn a
// lost snapshot into a slightly delayed one.
async function putWithRetry(bucket, key, buf, options) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await bucket.put(key, buf, options);
    } catch (err) {
      if (attempt === PUT_MAX_RETRIES - 1) throw err;
      await new Promise((r) => setTimeout(r, BASE_DELAY_MS * 2 ** attempt));
    }
  }
}

// R2 rejects list calls that pile up on the same prefix ("Reduce your
// concurrent request rate for the same object. (10058)") — this happens
// when a health/stats request lands while a collect cron fire is already
// touching the same day's prefix. Retrying turns a 500 into a slow 200.
async function listWithRetry(bucket, options) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await bucket.list(options);
    } catch (err) {
      if (attempt === LIST_MAX_RETRIES - 1) throw err;
      await new Promise((r) => setTimeout(r, BASE_DELAY_MS * 2 ** attempt));
    }
  }
}

// Returns the poll's outcome ("off_hours", "fetch_failed", "deduped",
// "written" or "error") and leaves the latest feed age, size and failure
// class on `state` for the per-fire New Relic event.
async function collect(env, state) {
  try {
    const hour = kyivHour(new Date());
    if (hour >= 0 && hour < 4) return "off_hours";

    const { buf, failure } = await fetchFeed(env);
    if (!buf) {
      state.feedFailure = failure;
      if (!state.warnedUnavailable) {
        state.warnedUnavailable = true;
        await captureToSentry(env, "GTFS feed unavailable after all retries", {
          level: "warning",
          tags: { stage: "fetch_feed", feed_failure: failure },
        });
      }
      return "fetch_failed";
    }
    state.bytes = buf.byteLength;

    let feedInfo = { headerTimestamp: null };
    try {
      feedInfo = parseFeedInfo(buf);
    } catch {
      // unexpected/malformed structure; still write the raw snapshot, just
      // without the derived metadata, dedup, and staleness signal below
    }

    if (feedInfo.headerTimestamp !== null) {
      const ageSecs = Date.now() / 1000 - feedInfo.headerTimestamp;
      state.feedAgeSecs = Math.round(ageSecs);
      if (ageSecs > STALE_FEED_THRESHOLD_SECS && !state.warnedStale) {
        state.warnedStale = true;
        await captureToSentry(env, `GTFS feed is stale (${Math.round(ageSecs)}s old)`, {
          level: "warning",
          tags: { stage: "stale_feed" },
        });
      }

      if (feedInfo.headerTimestamp === state.lastFeedTimestamp) {
        // identical to the last written snapshot; skip the write
        return "deduped";
      }
    }

    const now = new Date();
    const key = `raw/${now.toISOString().slice(0, 10)}/${now.toISOString()}.pb`;

    // Optional: only written when the Analytics Engine binding is
    // configured (see wrangler.toml). Safe to leave unbound.
    if (env.ANALYTICS) {
      env.ANALYTICS.writeDataPoint({
        blobs: [key],
        doubles: [buf.byteLength],
        indexes: ["gtfs-collector"],
      });
    }

    await putWithRetry(env.BUCKET, key, buf, {
      httpMetadata: { contentType: "application/x-protobuf" },
      customMetadata: {
        feedTimestamp: feedInfo.headerTimestamp !== null ? String(feedInfo.headerTimestamp) : "",
        bytes: String(buf.byteLength),
      },
    });
    // Only after a successful put: a failed write must not make the next
    // poll skip the same feed as a "duplicate".
    if (feedInfo.headerTimestamp !== null) state.lastFeedTimestamp = feedInfo.headerTimestamp;
    return "written";
  } catch (err) {
    await captureToSentry(env, err, { tags: { stage: "collect" } });
    return "error";
  }
}

// Archives the GTFS static feed (schedule data: routes, trips, stop_times,
// calendar) once a day, dated by the day it was fetched. Unlike the
// realtime feed, static rarely changes — a HEAD request's ETag/Last-Modified
// is compared against the last archived copy (tracked in STATIC_LATEST_KEY)
// so an unchanged feed costs one small request and no R2 write, not a
// redundant multi-MB copy every day. When the server sends no validators
// (or HEAD isn't supported) the body's SHA-256 is compared instead, so an
// unchanged feed still isn't re-archived daily.
//
// Motivation: gtfs-eta (a downstream consumer) always scores/trains against
// *current* static, even for past days — if the schedule changes, historical
// scoring silently uses the wrong era. Dated snapshots here let it pin each
// day to the static that was actually in effect.
//
// Returns { outcome, ... } for the daily New Relic event.
async function collectStatic(env) {
  try {
    const prevObj = await env.BUCKET.get(STATIC_LATEST_KEY);
    const prev = prevObj ? await prevObj.json() : null;

    // HEAD is only a cheap shortcut; on failure (e.g. 405) fall through to
    // the GET, which reports its own failure.
    const head = await fetch(feedUrl(env, "static.zip"), {
      method: "HEAD",
      signal: AbortSignal.timeout(STATIC_FETCH_TIMEOUT_MS),
    });
    if (head.ok && prev && sameValidators(prev, validators(head))) {
      return { outcome: "unchanged" }; // unchanged since the last archived copy
    }

    const res = await fetch(feedUrl(env, "static.zip"), { signal: AbortSignal.timeout(STATIC_FETCH_TIMEOUT_MS) });
    if (!res.ok) {
      await captureToSentry(env, `GTFS static feed GET failed (http_${res.status})`, {
        level: "warning",
        tags: { stage: "fetch_static" },
      });
      return { outcome: "fetch_failed", httpStatus: res.status };
    }
    const buf = await res.arrayBuffer();
    if (!isZip(buf)) {
      await captureToSentry(env, "GTFS static feed is not a zip archive", {
        level: "warning",
        tags: { stage: "fetch_static" },
      });
      return { outcome: "invalid_body", bytes: buf.byteLength };
    }

    const sha256 = await sha256Hex(buf);
    const { etag, lastModified } = validators(res);
    if (prev?.sha256 === sha256) {
      // Validators changed but content didn't: keep the existing dated copy,
      // just refresh the marker so tomorrow's HEAD can short-circuit again.
      await putWithRetry(env.BUCKET, STATIC_LATEST_KEY, JSON.stringify({ ...prev, etag, lastModified }), {
        httpMetadata: { contentType: "application/json" },
      });
      return { outcome: "unchanged_content", bytes: buf.byteLength };
    }

    const day = new Date().toISOString().slice(0, 10);
    const key = `static/${day}/static.zip`;
    const meta = { etag, lastModified, bytes: String(buf.byteLength) };

    await putWithRetry(env.BUCKET, key, buf, {
      httpMetadata: { contentType: "application/zip" },
      customMetadata: meta,
    });
    await putWithRetry(env.BUCKET, STATIC_LATEST_KEY, JSON.stringify({ ...meta, sha256, key, date: day }), {
      httpMetadata: { contentType: "application/json" },
    });
    return { outcome: "archived", bytes: buf.byteLength };
  } catch (err) {
    await captureToSentry(env, err, { tags: { stage: "collect_static" } });
    return { outcome: "error" };
  }
}

function validators(res) {
  return { etag: res.headers.get("etag") || "", lastModified: res.headers.get("last-modified") || "" };
}

// Only trusted when the server actually sent at least one validator; two
// empty strings would otherwise "match" forever.
function sameValidators(prev, cur) {
  if (!cur.etag && !cur.lastModified) return false;
  return prev.etag === cur.etag && prev.lastModified === cur.lastModified;
}

function isZip(buf) {
  // Local file header signature "PK\x03\x04"
  const b = new Uint8Array(buf, 0, Math.min(4, buf.byteLength));
  return b.length === 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;
}

async function sha256Hex(buf) {
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// --- Minimal dependency-free protobuf field walker ---
// We only need the GTFS-RT FeedMessage's header timestamp (for dedup +
// staleness detection). A full protobuf runtime is overkill for that, so
// this walks tags and skips values by wire type instead.

function readVarint(view, offset) {
  let result = 0;
  let shift = 0;
  let pos = offset;
  for (;;) {
    const byte = view.getUint8(pos);
    result += (byte & 0x7f) * 2 ** shift;
    pos++;
    if ((byte & 0x80) === 0) break;
    shift += 7;
  }
  return [result, pos - offset];
}

function skipField(view, offset, wireType) {
  switch (wireType) {
    case 0: {
      // varint
      const [, len] = readVarint(view, offset);
      return offset + len;
    }
    case 1:
      // 64-bit fixed
      return offset + 8;
    case 2: {
      // length-delimited
      const [len, lenBytes] = readVarint(view, offset);
      return offset + lenBytes + len;
    }
    case 5:
      // 32-bit fixed
      return offset + 4;
    default:
      throw new Error(`unsupported protobuf wire type ${wireType}`);
  }
}

function parseFeedInfo(buf) {
  const view = new DataView(buf);
  const size = buf.byteLength;
  let offset = 0;

  // Stops at the FeedHeader. Serializers write fields in number order, so
  // the header (field 1) comes first and the ~600 entities after it are
  // never walked; profiling showed walking them was ~20% of a cron fire's
  // CPU time.
  while (offset < size) {
    const [tag, tagLen] = readVarint(view, offset);
    offset += tagLen;
    const fieldNumber = tag >>> 3;
    const wireType = tag & 0x7;

    if (fieldNumber === 1 && wireType === 2) {
      const [len, lenBytes] = readVarint(view, offset);
      offset += lenBytes;
      return { headerTimestamp: parseHeaderTimestamp(view, offset, offset + len) };
    }
    offset = skipField(view, offset, wireType);
  }

  return { headerTimestamp: null };
}

function parseHeaderTimestamp(view, start, end) {
  let offset = start;
  while (offset < end) {
    const [tag, tagLen] = readVarint(view, offset);
    offset += tagLen;
    const fieldNumber = tag >>> 3;
    const wireType = tag & 0x7;
    if (fieldNumber === 3 && wireType === 0) {
      const [value] = readVarint(view, offset);
      return value; // uint64 seconds since epoch; safe as Number for realistic dates
    }
    offset = skipField(view, offset, wireType);
  }
  return null;
}

// Minimal dependency-free Sentry client. Builds a single-event envelope and
// POSTs it to the project's ingest endpoint derived from the DSN. Every event
// carries `service: "gtfs-collector"` so it can be filtered out of the shared
// Sentry project. Reporting failures are swallowed — they must never break
// collection.
async function captureToSentry(env, errorOrMessage, context = {}) {
  if (!env.SENTRY_DSN) return;
  try {
    const dsn = new URL(env.SENTRY_DSN);
    const projectId = dsn.pathname.slice(1);
    const endpoint = `${dsn.protocol}//${dsn.host}/api/${projectId}/envelope/`;
    const eventId = crypto.randomUUID().replace(/-/g, "");

    const event = {
      event_id: eventId,
      timestamp: Date.now() / 1000,
      platform: "javascript",
      level: context.level || "error",
      server_name: "gtfs-collector",
      environment: env.SENTRY_ENVIRONMENT || "production",
      tags: { service: "gtfs-collector", feed: feedName(env), ...context.tags },
    };

    if (errorOrMessage instanceof Error) {
      event.exception = {
        values: [
          {
            type: errorOrMessage.name,
            value: errorOrMessage.message,
            stacktrace: { frames: parseStackFrames(errorOrMessage.stack) },
          },
        ],
      };
    } else {
      event.message = String(errorOrMessage);
    }

    const envelope =
      JSON.stringify({ event_id: eventId, sent_at: new Date().toISOString(), dsn: env.SENTRY_DSN }) +
      "\n" +
      JSON.stringify({ type: "event" }) +
      "\n" +
      JSON.stringify(event);

    await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-sentry-envelope" },
      body: envelope,
    });
  } catch {
    // never let error reporting break the worker
  }
}

// Parse a V8 stack trace into Sentry frames (oldest call first).
function parseStackFrames(stack) {
  if (!stack) return [];
  return stack
    .split("\n")
    .slice(1)
    .map((line) => {
      const m = line.match(/at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/);
      return m ? { function: m[1] || "?", filename: m[2], lineno: +m[3], colno: +m[4] } : null;
    })
    .filter(Boolean)
    .reverse();
}

// Exposed for unit tests only; Cloudflare's Worker runtime only invokes the
// default export's `scheduled`/`fetch` handlers.
export const __testing = {
  isValidGtfsFeed,
  parseFeedInfo,
  readVarint,
  skipField,
  keyToTimestamp,
  kyivHour,
  computeStats,
  kyivUtcOffsetHours,
  resetDedup: () => {
    lastWrittenFeedTimestamp = null;
  },
  findLatestObject,
  collect,
  fetchFeed,
  putWithRetry,
  listWithRetry,
  collectStatic,
};

// Drives a worker that has no cron trigger (the free plan's five per account
// are taken): one poll per alarm, re-armed every 10s. Polling once per alarm,
// rather than sleeping through a minute as scheduled() does, keeps the object
// idle between polls, and idle time doesn't count against the free duration
// quota. The object can be evicted between alarms, so the current fire (six
// polls: outcomes, dedup marker, warning throttle) lives in storage.
export class Poller extends DurableObject {
  async kick() {
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now());
  }

  async alarm() {
    const start = Date.now();
    let interval = POLL_INTERVAL_MS;
    try {
      if ((await this.#poll(start)) === "off_hours") interval = OFF_HOURS_INTERVAL_MS;
      await this.#dailyStatic(new Date(start));
    } catch (err) {
      await captureToSentry(this.env, err, { tags: { stage: "poller" } });
    } finally {
      await this.ctx.storage.setAlarm(Math.max(start + interval, Date.now()));
    }
  }

  async #poll(start) {
    const fire = (await this.ctx.storage.get("fire")) ?? newFire(start, null);
    const outcome = await collect(this.env, fire.state);
    if (outcome === "off_hours") return outcome;

    fire.outcomes[outcome] = (fire.outcomes[outcome] ?? 0) + 1;
    fire.polls++;
    const done = fire.polls >= POLLS_PER_CRON;
    await this.ctx.storage.put("fire", done ? newFire(Date.now(), fire.state.lastFeedTimestamp) : fire);
    if (done) await recordFire(this.env, fire);
    return outcome;
  }

  // Same time as the Lviv worker's STATIC_CRON. The day is marked before the
  // attempt: a run killed midway must not be repeated on every alarm.
  async #dailyStatic(now) {
    const today = now.toISOString().slice(0, 10);
    if (now.getUTCHours() < 2 || (await this.ctx.storage.get("staticDay")) === today) return;
    await this.ctx.storage.put("staticDay", today);
    await archiveStatic(this.env);
  }
}

function newFire(startedAt, lastFeedTimestamp) {
  return { startedAt, polls: 0, outcomes: {}, state: { lastFeedTimestamp, warnedUnavailable: false, warnedStale: false } };
}
