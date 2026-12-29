import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { accounts, compute } from "../budget.mjs";
import { controller } from "../controller.mjs";
import { businessEnd, parseRates, rateStore, weightOf } from "../rates.mjs";

const minute = 60_000;
const day = 86400_000;
const account = "sample@example.invalid";
const model = "gpt-6.3-astra";
const business = "self_serve_business_prolite";
const iso = time => new Date(time).toISOString();
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-7, a + " ≠ " + b);
const lines = state => Object.fromEntries(state.view.ledger.rows);

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "week-split-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// 通过真实控制器和持久化层读写，网关的三个读数可以独立推进。
function fixture(t, plan = "ChatGPT Pro") {
  let now = businessEnd - 2 * day;
  t.mock.method(Date, "now", () => now);
  const dir = tmp(t);
  const week = { name: "7 days", used: 0, resetsAt: iso(now + 5 * day) };
  const card = { provider: "codex", user: account, plan, windows: [week] };
  const keys = [{ id: "a", name: "A" }, { id: "b", name: "B", lan: true }];
  const feed = [];
  const calls = [];
  const file = path.join(dir, "week-split.json");
  const prices = { loadCatalog() {}, current: () => rateStore(dir).current() };
  const api = async (url, body) => {
    calls.push(url);
    if (url.startsWith("quotas")) return { data: structuredClone([card]) };
    if (url.startsWith("usage/requests")) {
      const params = new URLSearchParams(url.split("?")[1]);
      const cursor = params.get("cursor");
      const count = Number(params.get("limit"));
      if (!cursor) {
        const offset = Number(params.get("offset"));
        const period = params.get("period");
        const [from, until] = period.split("..").map(Date.parse);
        const rows = period.includes("..") ?
          feed.filter(r => Date.parse(r.t) >= from && Date.parse(r.t) < until) : feed;
        return { rows: rows.slice().reverse().slice(offset, offset + count), total: rows.length };
      }
      if (cursor === "expired") throw Object.assign(Error("expired"), { status: 410 });
      const start = cursor === "now" ? feed.length : Number(cursor.slice(1));
      const rows = feed.slice(start, start + count);
      const next = start + rows.length;
      return { rows, next_cursor: "c" + next, has_more: next < feed.length, deleted: [] };
    }
    if (body) {
      const key = keys.find(k => k.id === body.key);
      if (body.limit) {
        key.limit = { ...body.limit, since: key.limit?.since || iso(now) };
        key.usedAll ??= [{ cost: 0 }];
      } else {
        delete key.limit;
        delete key.usedAll;
      }
    }
    return { keys: structuredClone(keys) };
  };
  const start = (revision = 0, options = {}) => ({
    action: "save", revision, accountId: accounts([card])[0].id,
    ids: ["a", "b"], shares: [50, 50], ...options,
  });
  function row(id, cost, fields = {}) {
    const value = {
      origin: "gateway", provider: "codex", providerAccount: account, served: model, t: iso(now),
      id: "r" + feed.length, callerKeyId: id, cost, ...fields,
    };
    feed.push(value);
    return value;
  }
  const open = () => controller(dir, api, prices);
  return {
    start, row, dir, calls, keys, week, card, feed, api, open, prices, app: open(),
    next: (ms = minute) => { now += ms; },
    save: config => fs.writeFileSync(file, JSON.stringify({ config })),
    saved: () => JSON.parse(fs.readFileSync(file, "utf8")).config,
  };
}

test("v1.2.2 upgrade keeps the 0.01/99.99 split, seed, history, native cost and original since", async t => {
  const f = fixture(t, business);
  const entries = f.keys.map(k => ({ id: k.id, status: { cost: 0 } }));
  const { next } = compute(accounts([f.card])[0], entries, null, { shares: [0.01, 99.99], seed: 1000 });
  next.history = [["old", 0]];
  f.save(next);
  const since = iso(Date.now() - minute);
  f.keys.forEach((key, i) => {
    key.limit = { ...next.rules[i], since };
    key.usedAll = [{ cost: i ? 126.3451432 : 0 }];
  });
  f.row("b", 126.3451432, { tier_sent: "priority" });
  f.week.used = 3;
  const state = await f.app.run();
  assert.equal(state.error, "");
  assert.deepEqual(state.view.shares, next.shares);
  assert.deepEqual(state.view.spent, [0, 126.3451432]);
  assert.deepEqual(state.view.caps, [0.1, 999.9]);
  assert.equal(lines(state).b.points, 3);
  assert.equal(lines(state).b.factor, 0.5);
  assert.equal(f.saved().version, 2);
  assert.deepEqual(f.saved().history, next.history);
  const backup = path.join(f.dir, "week-split.v1.bak.json");
  assert.deepEqual(JSON.parse(fs.readFileSync(backup)).config, next);
  const restarted = await f.open().run();
  assert.equal(lines(restarted).b.points, 3);
  assert.equal(f.calls.filter(c => c.includes("period=last:")).length, 1);
  assert.equal(f.calls.filter(c => c.includes("..")).length, 1);
  assert.ok(!f.calls.some(c => c.endsWith("/limit-key")));
  f.week.used = 5;
  f.keys[1].usedAll[0].cost += 70;
  f.row("b", 70, { tier_sent: "priority" });
  const after = await f.app.run();
  close(after.view.total, 196.3451432 * 0.5 * 20);
  assert.equal(f.saved().seed, 0);
  assert.equal(f.keys[1].limit.since, since);
});

test("v2.0.0 repair includes both pre-enrolment intervals exactly once, preserving pending and shares", async t => {
  const f = fixture(t, business);
  const prior = 46.399748;
  const cost = 210.1572368;
  const fast = { tier_sent: "priority" };
  f.week.holds = { priced: true, since: iso(Date.now() - 2 * minute), cost: 5131.139696 };
  f.row("b", 500, { ...fast, t: iso(Date.now() - 2 * minute - 1) });
  f.row("b", 90, { ...fast, t: iso(Date.now() - minute), providerAccount: "other" });
  f.row("b", 80, { ...fast, t: iso(Date.now() - minute), origin: "session" });
  f.row("b", 15.9007784, { ...fast, t: iso(Date.now() - minute) });
  f.row("b", prior - 15.9007784, { ...fast, t: iso(Date.now() - 10_000) });
  await f.app.run(f.start(0, { shares: [0.01, 99.99] }));
  f.keys[0].limit.since = iso(Date.now() - 30_000);
  f.row("b", cost, fast);
  f.keys[1].usedAll[0].cost = cost;
  f.week.used = 5;
  const previous = f.saved();
  previous.ledger.used = 5;
  previous.ledger.cursor = "c" + f.feed.length;
  delete previous.ledger.shared;
  Object.assign(previous.ledger.rows[1][1], {
    raw: cost, weighted: cost / 2, factor: 0.5, points: 5,
  });
  f.save(previous);
  f.next();
  f.row("b", 6, fast);
  f.keys[1].usedAll[0].cost += 6;
  const s = await f.open().run();
  assert.equal(s.error, "");
  const ledger = s.view.ledger;
  close(ledger.shared.openingCost, prior);
  close(ledger.outside, 5 * prior / (prior + cost));
  close(ledger.outside + lines(s).b.points, 5);
  close(s.view.total, 2565.569848);
  close(lines(s).b.pending, 3);
  close(lines(s).b.raw, cost + 6);
  assert.deepEqual(s.view.shares, [0.01, 99.99]);
  // 百分点先按百万分之一分配，再按万分之一美元写入原生限额。
  assert.ok(Math.abs(s.view.caps[1] - (5131.139696 - prior) * 0.9999) < 0.0001);
  const restarted = await f.open().run();
  assert.deepEqual(restarted.view.caps, s.view.caps);
  assert.equal(f.calls.filter(c => c.includes("..")).length, 1);
  f.week.used = 6;
  const after = await f.app.run();
  close(after.view.total, (prior + cost + 6) * 0.5 * 100 / 6);
  close(lines(after).b.points + after.view.ledger.outside, 6);
  close(lines(after).b.pending, 0);
});

test("a nonzero starting percentage already covers earlier consumption, then resets next week", async t => {
  const f = fixture(t);
  f.week.used = 20;
  f.row("a", 200, { t: iso(Date.now() - minute) });
  await f.app.run(f.start());
  f.row("b", 50);
  f.keys[1].usedAll[0].cost = 50;
  f.week.used = 25;
  const state = await f.app.run();
  assert.equal(state.view.total, 1000);
  assert.equal(state.view.ledger.shared.points, 20);
  assert.equal(state.view.pool, 80);
  assert.deepEqual(state.view.caps, [400, 400]);
  f.week.resetsAt = iso(Date.parse(f.week.resetsAt) + 7 * day);
  f.week.used = 0;
  f.keys[1].usedAll[0].cost = 0;
  const fresh = await f.app.run();
  assert.equal(fresh.view.ledger.shared?.openingCost || 0, 0);
  assert.equal(fresh.view.pool, 100);
});

test("a later joining key's earlier activity stays public and cannot be deducted twice", async t => {
  const f = fixture(t);
  const state = await f.app.run(f.start(0, { ids: ["a"], shares: [100] }));
  f.row("a", 40);
  f.row("b", 10);
  f.keys[0].usedAll[0].cost = 40;
  f.week.used = 5;
  f.next();
  const both = await f.app.run(f.start(state.revision));
  assert.equal(both.view.ledger.outside, 1);
  assert.equal(lines(both).a.points, 4);
  assert.equal(lines(both).b.points, 0);
  assert.deepEqual(both.view.caps, [495, 495]);
  assert.equal((await f.open().run()).view.ledger.outside, 1);
});

test("historical paging is bounded, commits once and avoids advancing the feed on partial data", async t => {
  const f = fixture(t);
  for (let i = 0; i < 2300; i++) f.row("a", 0.01, { t: iso(Date.now() - minute) });
  await f.app.run(f.start());
  f.row("a", 27);
  f.keys[0].usedAll[0].cost = 27;
  f.week.used = 5;
  const first = await f.app.run();
  assert.match(first.error, /正在核对/);
  assert.equal(f.saved().ledger.cursor, "c2300");
  assert.equal(f.calls.filter(c => c.includes("..")).length, 4);
  const next = await f.app.run();
  close(next.view.ledger.shared.openingCost, 23);
  close(next.view.ledger.outside, 2.3);
  close(next.view.total, 1000);
  assert.equal(f.saved().ledger.cursor, "c2301");
  assert.equal(f.calls.filter(c => c.includes("..")).length, 5);
});

test("a late pre-enrolment request in both the history and feed is counted once, even after retry", async t => {
  const f = fixture(t, business);
  await f.app.run(f.start());
  f.row("b", 20, { t: iso(Date.now() - 1), tier_sent: "priority" });
  f.row("a", 40);
  f.keys[0].usedAll[0].cost = 40;
  f.week.used = 5;
  const failing = controller(f.dir, async (url, body) => {
    if (body?.key === "b") throw Error("write failed");
    return f.api(url, body);
  }, f.prices);
  assert.match((await failing.run()).error, /write failed/);
  assert.equal(f.saved().ledger.cursor, "c0");
  assert.equal(f.saved().ledger.shared, undefined);
  const s = await f.open().run();
  close(s.view.ledger.shared.weighted, 10);
  close(s.view.ledger.outside, 1);
  close(s.view.total, 1000);
  close(lines(s).a.points, 4);
});

test("simultaneous Standard and Fast consume equal weekly points during the Business promotion", async t => {
  const f = fixture(t, business);
  await f.app.run(f.start());
  f.keys[0].usedAll[0].cost = 40;
  f.keys[1].usedAll[0].cost = 80;
  f.row("a", 40);
  f.row("b", 80, { tier_sent: "priority" });
  f.week.used = 8;
  const s = await f.app.run();
  assert.equal(s.view.total, 1000);
  assert.deepEqual(s.view.caps, [500, 1000]);
  assert.deepEqual(s.view.available, [46, 46]);
  assert.equal(lines(s).b.latest.inferred, true);
  const adjusted = await f.app.run(f.start(s.revision, { shares: [70, 30] }));
  assert.deepEqual(adjusted.view.caps, [700, 600]);
  assert.equal(lines(adjusted).b.points, 4);
});

test("actual tier, long-context price and request date take precedence", t => {
  const rates = rateStore(tmp(t)).current();
  rates.models[model] = {
    input: 8, output: 40, cache_read: 0.4,
    tiers: [{ tier: { type: "context", size: 200 }, input: 16 }],
  };
  const r = { served: "codex/" + model, tier_sent: "priority", t: iso(businessEnd - 1),
    cost: 1, in: 100, out: 20, cache_read: 200 };
  close(weightOf(r, business, rates).weight, 0.00248);
  close(weightOf({ ...r, t: iso(businessEnd) }, business, rates).weight, 0.00496);
  close(weightOf(r, "Pro", rates).weight, 0.00496);
  assert.equal(weightOf({ ...r, tier_served: "default" }, business, rates).weight, 1);
  assert.equal(weightOf({ ...r, served: "unknown" }, "Pro", rates).fallback, true);
  assert.equal(weightOf({ ...r, served: "gpt-6.1-sol" }, "Pro", rates).weight, 1.25);
});

test("manual rate affects new matching calls only and survives a restart", async t => {
  const f = fixture(t);
  const start = await f.app.run(f.start());
  const override = { model, tier: "priority", multiple: 1, until: Date.now() + minute };
  const state = await f.app.run(f.start(start.revision, { override }));
  const before = Date.now();
  f.next();
  f.keys[0].usedAll[0].cost = 40;
  f.row("a", 20, { tier_sent: "priority", t: iso(before) });
  f.row("a", 20, { tier_sent: "priority" });
  f.week.used = 6;
  const after = await f.open().run();
  assert.equal(lines(after).a.weighted, 30);
  assert.equal(after.view.total, 500);
  await assert.rejects(f.app.run(f.start(state.revision, { override })), /临时规则/);
  const cleared = await f.app.run(f.start(state.revision, { override: null }));
  assert.equal(lines(cleared).a.weighted, 30);
  assert.equal(f.saved().override, undefined);
});

test("lagging quota combines batches across restarts and ignores repeated rows and stale percentages", async t => {
  const f = fixture(t);
  f.week.holds = { priced: true, cost: 1000 };
  await f.app.run(f.start());
  f.keys[0].usedAll[0].cost = 30;
  const row = f.row("a", 30);
  const s = await f.app.run();
  assert.equal(lines(s).a.pending, 30);
  assert.deepEqual(s.view.caps, [500, 500]);
  f.feed.push(row);
  f.keys[1].usedAll[0].cost = 20;
  f.row("b", 20);
  f.week.used = 5;
  const result = await f.open().run();
  assert.equal(lines(result).a.points, 3);
  assert.equal(lines(result).b.points, 2);
  f.week.used = 4;
  const same = await f.app.run();
  assert.equal(same.view.used, 5);
  assert.equal(lines(same).a.weighted, 30);
  f.keys[0].usedAll[0].cost = 0;
  assert.match((await f.app.run()).error, /回退/);
  assert.equal(f.saved().ledger.used, 5);
});

test("a quota header and feed row can precede the native cost", async t => {
  const f = fixture(t, business);
  await f.app.run(f.start());
  f.keys[0].usedAll[0].inFlight = 12;
  f.week.used = 5;
  f.row("a", 100, { tier_sent: "priority" });
  const waiting = await f.app.run();
  assert.equal(waiting.view.ledger.unsettled, 5);
  f.keys[0].usedAll[0] = { cost: 100 };
  const settled = await f.open().run();
  assert.equal(lines(settled).a.points, 5);
  assert.equal(lines(settled).a.weighted, 50);
  assert.equal(settled.view.ledger.outside, 0);
  assert.equal(settled.view.total, 1000);
});

test("only the bound account contributes, outside consumption shrinks the pool and replay is ignored", async t => {
  const f = fixture(t);
  await f.app.run(f.start());
  f.row("a", 80, { providerAccount: "different" });
  f.row("a", 10, { providerAccount: "codex/" + account });
  f.row("a", 30, { provider: "elsewhere" });
  f.row("a", 30, { origin: "session" });
  const other = f.row("unselected", 10);
  f.keys[0].usedAll[0].cost = 90;
  f.week.used = 6;
  const s = await f.app.run();
  assert.equal(s.view.ledger.foreign, 80);
  assert.equal(s.view.ledger.outside, 3);
  assert.equal(lines(s).a.points, 3);
  assert.ok(s.view.caps);
  f.feed.push(other);
  f.week.used += 2;
  const s2 = await f.app.run();
  assert.equal(s2.view.ledger.outside, 5);
  assert.equal(s2.view.ledger.other, 0);
  assert.equal(s2.view.pool, 95);
  assert.deepEqual(s2.view.limits, [47.5, 47.5]);
  await assert.rejects(f.app.run(f.start(s2.revision, { accountId: "different" })), /账号/);
});

test("reservations, removal and rejoin protect spent points and reset only on rollover", async t => {
  const f = fixture(t);
  await f.app.run(f.start());
  f.keys[0].usedAll[0] = { cost: 120, reservedCost: 30, inFlight: 4 };
  f.row("a", 120);
  f.week.used = 12;
  const s = await f.app.run();
  const changed = await f.app.run(f.start(s.revision, { shares: [1, 99] }));
  assert.deepEqual(changed.view.caps, [150, 850]);
  const remove = f.start(changed.revision, { ids: ["b"], shares: [100] });
  await assert.rejects(f.app.run(remove), /结算/);
  f.keys[0].usedAll[0] = { cost: 120 };
  const solo = await f.app.run(remove);
  assert.deepEqual(solo.view.caps, [880]);
  const joined = await f.app.run(f.start(solo.revision, { shares: [25, 75] }));
  assert.equal(lines(joined).a.points, 12);
  assert.equal(f.keys[0].limit.cost, 130);
  f.week.used = 0;
  f.week.resetsAt = iso(Date.parse(f.week.resetsAt) + 7 * day);
  const reset = await f.app.run();
  assert.equal(lines(reset).a.points, 0);
  assert.deepEqual(reset.view.shares, [50, 50]);
  assert.equal(f.keys[0].limit.cost, 500);
  assert.deepEqual(f.saved().history, []);
});

test("the early estimate cannot raise a cap on a lagging quota, rollover rereads the counters", async t => {
  const f = fixture(t);
  f.week.holds = { priced: true, cost: 1000 };
  await f.app.run(f.start());
  f.keys[0].usedAll[0].cost = 80;
  f.row("a", 80);
  f.week.used = 3;
  assert.deepEqual((await f.app.run()).view.caps, [500, 500]);
  const app = controller(f.dir, async (url, body) => {
    if (url.startsWith("quotas")) {
      f.week.used = 0;
      f.week.resetsAt = iso(Date.parse(f.week.resetsAt) + 7 * day);
      f.keys[0].usedAll[0].cost = 0;
    }
    return f.api(url, body);
  }, f.prices);
  const state = await app.run();
  assert.deepEqual(state.view.spent, [0, 0]);
  assert.equal(lines(state).a.pending, 0);
});

test("a manual change to the native counting start blocks writes even if the cost is unchanged", async t => {
  const f = fixture(t);
  await f.app.run(f.start());
  await f.app.run();
  f.keys[1].limit.since = iso(Date.now() + 1000);
  f.calls.length = 0;
  const result = await f.app.run();
  assert.match(result.error, /计量起点/);
  assert.ok(!f.calls.some(route => route.endsWith("/limit-key")));
});

test("expired cursor rebuilds weights from history without counting old cost twice", async t => {
  const f = fixture(t, business);
  await f.app.run(f.start());
  f.keys[0].usedAll[0].cost = 100;
  f.row("a", 100);
  f.week.used = 10;
  await f.app.run();
  const config = f.saved();
  config.ledger.cursor = "expired";
  f.save(config);
  f.row("a", 20, { tier_sent: "priority" });
  f.keys[0].usedAll[0].cost = 120;
  f.week.used = 12;
  const s = await f.app.run();
  assert.equal(lines(s).a.weighted, 110);
  assert.equal(lines(s).a.points, 12);
  assert.equal(f.saved().ledger.cursor, "c2");
  assert.equal(s.view.ledger.approximate, true);
});

test("bounded catch-up, concurrent ticks, and a failed feed preserve the committed cursor", async t => {
  const f = fixture(t);
  await f.app.run(f.start());
  for (let i = 0; i < 4500; i++) f.row(i % 2 ? "a" : "b", 0.01);
  for (const key of f.keys) key.usedAll[0].cost = 22.5;
  f.week.used = 5;
  f.calls.length = 0;
  f.next();
  await Promise.all(Array.from({ length: 1000 }, () => f.app.run(null, true)));
  assert.equal(f.calls.filter(p => p.includes("cursor=")).length, 8);
  assert.equal(f.saved().ledger.cursor, "c0");
  assert.equal(f.app.checkDelay(), 5000);
  f.next(5000);
  const s = await f.app.run(null, true);
  assert.equal(f.saved().ledger.cursor, "c4500");
  assert.equal(lines(s).a.points, 2.5);
  assert.equal(lines(s).b.points, 2.5);
  assert.equal(f.calls.filter(p => p.endsWith("/limit-key")).length, 2);
  const failing = controller(f.dir, async (url, body) => {
    if (url.includes("cursor=")) throw Error("feed offline");
    return f.api(url, body);
  }, f.prices);
  assert.match((await failing.run()).error, /offline/);
  assert.equal(f.saved().ledger.cursor, "c4500");
});

test("unrecognized state and interrupted v2 writes never restart sampling", async t => {
  const f = fixture(t);
  await f.app.run(f.start());
  f.week.used = 8;
  f.keys[0].usedAll[0].cost = 80;
  f.row("a", 80);
  let writes = 0;
  const failing = controller(f.dir, async (url, body) => {
    if (body && ++writes === 2) throw Error("second write failed");
    return f.api(url, body);
  }, f.prices);
  assert.match((await failing.run()).error, /failed/);
  assert.ok(f.keys.every(key => key.limit.usedPct === 5));
  assert.equal(f.saved().ledger.cursor, "c0");
  const recovered = await f.open().run();
  assert.equal(lines(recovered).a.points, 8);
  f.save({ ...f.saved(), version: 3 });
  const blocked = await f.open().run();
  assert.match(blocked.error, /版本/);
  assert.equal(f.saved().version, 3);
});

test("daily upstream refresh validates the entire table and keeps the last good local cache", async t => {
  const dir = tmp(t);
  const text = "var planTierTimes = map[[2]string]float64{\n" +
    Array.from({ length: 5 }, (_, i) => '{"sample-' + i + '", "priority"}: 1.5,').join("\n") + "\n}";
  let calls = 0;
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const store = rateStore(dir, async () => new Response(++calls === 1 ? text : "bad data"));
  await Promise.all([store.sync(), store.sync()]);
  assert.equal(calls, 1);
  assert.equal(store.current().table["sample-2/priority"], 1.5);
  assert.throws(() => parseRates(text.replace("1.5", "0")));
  assert.throws(() => parseRates(text.replace("sample-0", "sample-1")));
  now += day;
  await store.sync();
  assert.equal(store.current().failed, true);
  assert.equal(rateStore(dir).current().table["sample-2/priority"], 1.5);
});
