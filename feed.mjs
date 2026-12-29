import { weightOf } from "./rates.mjs";

const pageSize = 500;
const endpoint = "usage/requests?";
const windowLength = 7 * 86_400_000;

export class CatchingUp extends Error {}

function addRow(batch, row, context, history) {
  if (!["codex", "chatgpt-api"].includes(row.provider) ||
      (row.origin != null && row.origin !== "gateway") || row.source || row.computer ||
      !Number.isFinite(row.cost) || row.cost <= 0) return;
  const at = Date.parse(row.t);
  if (!Number.isFinite(at) || at < context.week.reset - windowLength || at >= context.week.reset) return;
  const key = row.callerKeyId;
  const since = context.since.get(key);
  const member = since !== undefined && at >= since;
  if (history) {
    const remaining = context.remaining.get(key) || 0;
    if (!member || remaining <= 0) return;
    if (remaining <= row.cost + 1e-7) context.remaining.delete(key);
    else context.remaining.set(key, remaining - row.cost);
  }
  const account = String(row.providerAccount || "").toLowerCase();
  const matches = account && (account === context.user || account === "codex/" + context.user);
  if (!member && !matches) return;
  if (!history && row.id) {
    if (batch.seen.has(row.id)) {
      batch.approximate = true;
      return;
    }
    batch.seen.add(row.id);
    if (batch.seen.size > 512) batch.seen.delete(batch.seen.values().next().value);
  }
  const result = weightOf(row, context.week.plan, context.rates, context.override);
  if (!member) {
    batch.other += result.weight;
    return;
  }
  const item = batch.keys.get(key) || { raw: 0, matched: 0, weight: 0 };
  batch.keys.set(key, item);
  item.raw += row.cost;
  // 网关的原生金额会包含同一 Key 走其他账号的请求，只有选中账号参与分摊。
  if (account && !matches) return;
  if (!account || result.fallback) batch.approximate = true;
  item.matched += row.cost;
  item.weight += result.weight;
  if (!item.latest || at > item.latest.at) {
    const { model, tier, multiple, inferred, fallback } = result;
    item.latest = { model, tier, multiple, inferred, fallback, at };
  }
}

// 旧版本只有每把 Key 的金额。升级时补读最近的明细用于估计混合档位，
// 已用总额以 Magpie 的 usedAll 为准。只在首次迁移或游标失效时读历史。
async function recent(api, batch, context) {
  let offset = 0;
  for (let page = 0; page < 4; page++) {
    const result = await api(endpoint + "period=last:168h&limit=" + pageSize + "&offset=" + offset);
    if (!Array.isArray(result.rows) || result.unread) {
      batch.approximate = true;
      return;
    }
    for (const row of result.rows) addRow(batch, row, context, true);
    offset += result.rows.length;
    if (!context.remaining.size || !result.rows.length || offset >= result.total) return;
  }
  batch.approximate = true;
}

export function activityReader(api) {
  let backlog;
  let unsupportedUntil = 0;
  return async function read(week, entries, config, rates) {
    const ledger = config?.ledger;
    if (!ledger && Date.now() < unsupportedUntil) return null;
    const base = ledger?.cursor || "now";
    const since = new Map();
    for (const entry of entries) {
      const rule = entry.before[entry.index];
      if (rule) since.set(entry.id, Date.parse(rule.since) || 0);
    }
    const context = { week, rates, override: config?.override, since, user: week.account.slice(6).toLowerCase() };
    const fresh = () => ({
      base, account: week.id, reset: week.reset, cursor: base, keys: new Map(), other: 0, approximate: false,
      seen: new Set(ledger?.seen), sampled: false,
    });
    const resume = backlog?.base === base && backlog.account === week.id && backlog.reset === week.reset;
    let batch = resume ? backlog : fresh();
    backlog = undefined;
    for (let page = 0; page < 8; page++) {
      let feed;
      try {
        feed = await api(endpoint + "cursor=" + encodeURIComponent(batch.cursor) + "&limit=" + pageSize);
      } catch (error) {
        if (batch.cursor !== "now" && (error.status === 410 || error.status === 400)) {
          batch = fresh();
          batch.cursor = "now";
          batch.approximate = true;
          continue;
        }
        if (!ledger && error.status === 404) {
          unsupportedUntil = Date.now() + 600_000;
          return null;
        }
        throw error;
      }
      if (!feed?.next_cursor && !ledger && !feed?.rows) {
        unsupportedUntil = Date.now() + 600_000;
        return null;
      }
      if (typeof feed?.next_cursor !== "string" || !feed.next_cursor || !Array.isArray(feed.rows) ||
          feed.unread || (feed.has_more && feed.next_cursor === batch.cursor)) {
        throw Error("用量增量暂不可用，已保留上次进度。");
      }
      if (batch.cursor === "now" && config) {
        const sameWeek = Math.abs(week.reset - config.reset) <= 300_000;
        const history = new Map(sameWeek ? config.history : []);
        const lines = new Map(sameWeek ? ledger?.rows : []);
        context.remaining = new Map();
        for (const entry of entries) {
          const recorded = (lines.get(entry.id)?.raw || 0) - (history.get(entry.id) || 0);
          const delta = entry.status?.cost - Math.max(0, recorded);
          if (delta > 0) context.remaining.set(entry.id, delta);
        }
        if (context.remaining.size) {
          batch.sampled = true;
          await recent(api, batch, context);
        }
      }
      for (const row of feed.rows) addRow(batch, row, context, false);
      if (feed.deleted?.length) batch.approximate = true;
      batch.cursor = feed.next_cursor;
      if (!feed.has_more) return batch;
    }
    // 控制每轮对网关的读负载。只保留各 Key 的汇总，进程中断时从已提交的游标重放。
    backlog = batch;
    throw new CatchingUp("正在追赶新增请求，暂时沿用上次限额。");
  };
}
