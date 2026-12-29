import { weightOf } from "./rates.mjs";

const pageSize = 500;
const endpoint = "usage/requests?";
const windowLength = 7 * 86_400_000;

export class CatchingUp extends Error {}

function requestTime(row, context) {
  if (!["codex", "chatgpt-api"].includes(row.provider) ||
      (row.origin != null && row.origin !== "gateway") || row.source || row.computer ||
      !Number.isFinite(row.cost) || row.cost <= 0) return;
  const at = Date.parse(row.t);
  if (at >= context.start && at < context.week.reset) return at;
}

function sameAccount(row, user) {
  const account = String(row.providerAccount || "").toLowerCase();
  return account === user || account === "codex/" + user;
}

function addRow(batch, row, context, history) {
  const at = requestTime(row, context);
  if (at === undefined) return;
  const key = row.callerKeyId;
  const since = context.since.get(key);
  const member = since !== undefined && at >= since;
  if (history) {
    const remaining = context.remaining.get(key) || 0;
    if (!member || remaining <= 0) return;
    if (remaining <= row.cost + 1e-7) context.remaining.delete(key);
    else context.remaining.set(key, remaining - row.cost);
  }
  const matches = sameAccount(row, context.user);
  if (!member && !matches) return;
  // 迟写入的旧请求可能同时出现在时间区间和游标页，只归入期初记录一次。
  if (!member && batch.opening && at < batch.opening.end && at < (since ?? batch.opening.first)) return;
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
  if (row.providerAccount && !matches) return;
  if (!row.providerAccount || result.fallback) batch.approximate = true;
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

// 网关按本机时区解析分钟区间，右边界不含该分钟。再逐条按真实时间过滤。
function localMinute(time) {
  const offset = new Date(time).getTimezoneOffset() * 60_000;
  return new Date(time - offset).toISOString().slice(0, 16);
}

// 首次看到原生规则的 since 后补一次旧记录。固定区间分页，避免并发新增请求
// 挤动 offset。只缓存汇总，失败时与原生金额、游标一起重试。
function openingReader(api) {
  let pending;
  return async function opening(context, config) {
    const { week, since, start } = context;
    const empty = { raw: 0, weight: 0, initial: 0 };
    if (Math.abs(week.reset - config.reset) > 300_000 || !since.size) return empty;
    const first = Math.min(...since.values());
    const last = Math.max(...since.values());
    // 旧账已分摊过的其他用量缺少逐条归属，只补确定不会与它重叠的部分。
    const recorded = config.ledger?.outside || config.ledger?.other;
    const end = Math.min(recorded ? first : last, Date.now());
    if (end <= start) return empty;
    const period = localMinute(start) + ".." + localMinute(Math.ceil(end / 60_000) * 60_000);
    const key = JSON.stringify([week.id, week.reset, start, end, [...since]]);
    if (pending?.key !== key) {
      pending = { key, offset: 0, ...empty, approximate: !!recorded && first < last };
    }
    const history = new Map(config.history);
    for (let page = 0; page < 4; page++) {
      let result;
      try {
        result = await api(endpoint + "period=" + encodeURIComponent(period) +
          "&limit=" + pageSize + "&offset=" + pending.offset);
      } catch (error) {
        if (![400, 404].includes(error.status)) throw error;
        return { ...empty, approximate: true };
      }
      if (!Array.isArray(result.rows) || result.unread || !Number.isSafeInteger(result.total) ||
          pending.offset + result.rows.length > result.total) {
        pending = undefined;
        throw Error("历史用量暂不可读，已保留上次限额。");
      }
      if (pending.total !== undefined && pending.total !== result.total) {
        pending = undefined;
        throw new CatchingUp("历史记录已更新，正在重新核对。");
      }
      pending.total = result.total;
      const pageTotals = { raw: 0, weight: 0, initial: 0 };
      for (const row of result.rows) {
        const at = requestTime(row, context);
        const id = row.callerKeyId;
        if (at === undefined || at >= end || at >= (since.get(id) ?? first) ||
            !sameAccount(row, context.user)) continue;
        // 曾经移除又加入的 Key 已有历史扣款，无法还原旧区间时跳过它。
        if (history.get(id) > 0) {
          pending.approximate = true;
          continue;
        }
        const value = weightOf(row, week.plan, context.rates, context.override);
        pageTotals.raw += row.cost;
        pageTotals.weight += value.weight;
        if (at < first) pageTotals.initial += value.weight;
        if (value.fallback) pending.approximate = true;
      }
      pending.raw += pageTotals.raw;
      pending.weight += pageTotals.weight;
      pending.initial += pageTotals.initial;
      pending.offset += result.rows.length;
      if (pending.offset >= result.total) {
        const { raw, weight, initial, approximate } = pending;
        pending = undefined;
        return { raw, weight, initial, approximate, first, end };
      }
      if (!result.rows.length) throw Error("历史用量返回不完整，已暂停校准。");
    }
    throw new CatchingUp("正在核对启用分配前的用量，暂时沿用上次限额。");
  };
}

export function activityReader(api) {
  const opening = openingReader(api);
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
    const start = week.since > 0 && week.since < week.reset ? week.since : week.reset - windowLength;
    const context = { week, start, rates, override: config?.override, since, user: week.account.slice(6).toLowerCase() };
    const fresh = () => ({
      base, account: week.id, reset: week.reset, cursor: base, keys: new Map(), other: 0, approximate: false,
      seen: new Set(ledger?.seen), sampled: false,
    });
    const resume = backlog?.base === base && backlog.account === week.id && backlog.reset === week.reset;
    let batch = resume ? backlog : fresh();
    backlog = undefined;
    const rollover = config && week.reset > config.reset + 300_000;
    if (ledger && (!ledger.shared || rollover) && !batch.opening) {
      batch.opening = await opening(context, config);
      if (batch.opening.approximate) batch.approximate = true;
    }
    for (let page = 0; page < 8; page++) {
      let feed;
      try {
        feed = await api(endpoint + "cursor=" + encodeURIComponent(batch.cursor) + "&limit=" + pageSize);
      } catch (error) {
        if (batch.cursor !== "now" && (error.status === 410 || error.status === 400)) {
          batch = { ...fresh(), opening: batch.opening };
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
        if (!ledger && !batch.opening) {
          batch.opening = await opening(context, config);
          if (batch.opening.approximate) batch.approximate = true;
        }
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
