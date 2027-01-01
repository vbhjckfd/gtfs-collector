import { env, createExecutionContext, runDurableObjectAlarm, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { Poller } from "../src/worker.js";
import { buildFeedMessage } from "./protobuf-helpers.js";

const VEHICLES = "https://track.ua-gis.com/gtfs/loda/vehicle_position";
const STATIC = "https://track.ua-gis.com/gtfs/loda/static.zip";
const ZIP = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]);

const poller = () => env.POLLER.get(env.POLLER.idFromName("main"));
const nextAlarm = () => runInDurableObject(poller(), (_, state) => state.storage.getAlarm());
const now = () => Math.floor(Date.now() / 1000);

// Serves the loda feed only, like upstream; `feedTimestamp` is read on every request.
let feedTimestamp;
let requested;
let nrEvents;
function stubUpstream({ feedStatus = 200 } = {}) {
  requested = [];
  nrEvents = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url, opts) => {
      requested.push(String(url));
      if (url === VEHICLES) return new Response(buildFeedMessage({ timestamp: feedTimestamp }), { status: feedStatus });
      if (url === STATIC) return new Response(opts?.method === "HEAD" ? null : ZIP, { headers: { etag: '"a"' } });
      if (String(url).includes("nr-data.net")) {
        nrEvents.push(...JSON.parse(opts.body));
        return new Response("{}");
      }
      return new Response("no such feed", { status: 404 });
    }),
  );
}

async function get(path) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`https://example.com${path}`), env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

const keys = async (prefix) => (await env.BUCKET.list({ prefix })).objects.map((o) => o.key);

beforeEach(async () => {
  for (const key of await keys("")) await env.BUCKET.delete(key);
  await runInDurableObject(poller(), (_, state) => state.storage.deleteAll());
  vi.useFakeTimers({ toFake: ["Date"] });
  // Far in the future: the runtime fires an alarm set in the real past by itself.
  vi.setSystemTime(new Date("2040-07-08T07:00:00.000Z")); // 10:00 Kyiv
  feedTimestamp = now();
  stubUpstream();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("loda feed selection", () => {
  it("collects positions and static from the loda feed, in the same key layout", async () => {
    expect((await get("/")).status).toBe(200);
    expect((await get("/static")).status).toBe(200);

    expect(await keys("raw/")).toEqual(["raw/2040-07-08/2040-07-08T07:00:00.000Z.pb"]);
    expect(await keys("static/")).toContain("static/2040-07-08/static.zip");
    expect(new Set(requested)).toEqual(new Set([VEHICLES, STATIC]));
  });
});

describe("loda poller", () => {
  it("is started by /health and then polls every 10 seconds", async () => {
    expect(await nextAlarm()).toBeNull();
    await get("/health");
    expect(await nextAlarm()).not.toBeNull();

    await runDurableObjectAlarm(poller());

    expect(await keys("raw/")).toHaveLength(1);
    expect(await nextAlarm()).toBe(Date.parse("2040-07-08T07:00:10.000Z"));
  });

  it("does not store an unchanged feed twice, even after the object was evicted", async () => {
    await get("/health");
    await runDurableObjectAlarm(poller());
    vi.setSystemTime(new Date("2040-07-08T07:00:10.000Z"));
    // What an eviction leaves: a new instance over the same storage.
    await runInDurableObject(poller(), (_, state) => new Poller(state, env).alarm());
    expect(await keys("raw/")).toHaveLength(1);

    vi.setSystemTime(new Date("2040-07-08T07:00:20.000Z"));
    feedTimestamp = now();
    await runDurableObjectAlarm(poller());
    expect(await keys("raw/")).toHaveLength(2);
  });

  it("keeps polling after a failed poll", async () => {
    await get("/health");
    vi.spyOn(env.BUCKET, "put").mockRejectedValue(new Error("10001"));
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network down"); }));
    await runDurableObjectAlarm(poller());
    expect(await nextAlarm()).not.toBeNull();
    vi.restoreAllMocks();
  }, 15_000);

  it("collects nothing between 00:00 and 04:00 Kyiv and checks once a minute", async () => {
    vi.setSystemTime(new Date("2040-07-08T00:30:00.000Z")); // 03:30 Kyiv
    await get("/health");
    await runDurableObjectAlarm(poller());
    expect(await keys("raw/")).toHaveLength(0);
    expect(await nextAlarm()).toBe(Date.parse("2040-07-08T00:31:00.000Z"));
  });

  it("archives static once a day, after 02:00 UTC", async () => {
    vi.setSystemTime(new Date("2040-07-08T01:59:00.000Z"));
    await get("/health");
    await runDurableObjectAlarm(poller());
    expect(requested).not.toContain(STATIC);

    vi.setSystemTime(new Date("2040-07-08T02:00:00.000Z"));
    await runDurableObjectAlarm(poller());
    expect(await keys("static/2040-07-08/")).toEqual(["static/2040-07-08/static.zip"]);

    requested = [];
    vi.setSystemTime(new Date("2040-07-08T02:00:10.000Z"));
    await runDurableObjectAlarm(poller());
    expect(requested).not.toContain(STATIC);
  });

  it("sends one New Relic event per six polls, labelled with the feed", async () => {
    await runInDurableObject(poller(), (instance) => {
      instance.env = { ...env, NEW_RELIC_LICENSE_KEY: "test-key" };
    });
    vi.setSystemTime(new Date("2040-07-08T01:30:00.000Z")); // 04:30 Kyiv, before the static run
    await get("/health");
    for (let i = 0; i < 7; i++) {
      if (i !== 1) feedTimestamp = now(); // the second poll sees an unchanged feed
      await runDurableObjectAlarm(poller());
      vi.setSystemTime(Date.now() + 10_000);
    }
    expect(nrEvents).toHaveLength(1);
    expect(nrEvents[0]).toMatchObject({ eventType: "GtfsCollectorFire", feed: "loda", polls: 6, written: 5, deduped: 1 });
  });
});
