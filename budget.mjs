import { allocate, equalShares, quotaBudget, validShares } from "./allocation.mjs";
import { measuredTotal, settle } from "./ledger.mjs";
import { business, businessEnd, overrideFor } from "./rates.mjs";
import { createHash } from "node:crypto";

const weekNames = new Set(["7 days", "weekly", "week", "7d", "168 hours"]);
const scope = ["codex/*", "chatgpt-api/*"];
const digest = text => createHash("sha256").update(text).digest("hex");

export function accounts(cards) {
  const results = [];
  for (const card of cards) {
    if (card.provider !== "codex" || !card.user || card.from) continue;
    const weeks = (card.windows || []).filter(w =>
      weekNames.has(w.name.toLowerCase()) && !w.lane && !w.text && !w.unlimited);
    if (weeks.length !== 1) continue;
    const w = weeks[0];
    const reset = Date.parse(w.resetsAt);
    const used = w.used;
    const id = digest(card.user);
    const label = [card.plan || "Codex", card.user.slice(0, 2) + "•••", id.slice(0, 4)].join(" · ");
    const available = !card.error && !card.readError && !w.notReadSince &&
      Number.isFinite(used) && used >= 0 && used <= 100 && reset > Date.now();
    const h = w.holds;
    const estimate = h?.priced && h.cost > 0 && Number.isFinite(h.cost) && !h.asOf ? h.cost : 0;
    const since = !h?.prevAt && !h?.asOf ? Date.parse(h?.since) : NaN;
    results.push({ id, label, used, reset, since, available, estimate, prior: !!h?.prevAt, plan: card.plan || "",
      account: "codex/" + card.user, window: w.name });
  }
  return results;
}

export function ordinary(k) {
  // 默认共享密钥也有独立的 ID 和限额，使用同一把密钥的客户端合并计量。
  return !!k.id && !k.group && !k.admin && !k.readOnly && !k.browser &&
    !k.library && !k.usage && !k.memory && !k.expiresAt && !k.issuerId;
}

export function rules(k) {
  return k.limit ? [k.limit, ...(k.moreLimits || [])] : [];
}

function overlaps(rule, account) {
  if (rule.period !== "account" || rule.account?.toLowerCase() !== account.toLowerCase() ||
      !weekNames.has(rule.accountWindow?.toLowerCase())) return false;
  return !rule.models?.length || rule.models.some(m => /^(codex|chatgpt-api|\*)\//i.test(m));
}

export function sameRule(a, b) {
  if (!a || !b) return !a && !b;
  // Magpie 为新规则填写 since，更新金额时保留它。
  return a.period === b.period && a.account === b.account && a.accountWindow === b.accountWindow &&
    (a.cost || 0) === (b.cost || 0) && (a.usedPct || 0) === (b.usedPct || 0) &&
    !a.tokens && !b.tokens && JSON.stringify(a.models) === JSON.stringify(b.models);
}

export function targets(keys, ids, account, previous) {
  if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length) {
    throw Error("请至少选择一把 Key，每把 Key 只能添加一次。");
  }
  const byId = new Map(keys.map(key => [key.id, key]));
  const expected = new Map(previous?.ids.map((id, i) => [id, previous.rules[i]]));
  const selected = new Set(ids);
  const all = new Set([...ids, ...expected.keys()]);
  return Array.from(all, id => {
    const key = byId.get(id);
    if (!key || !ordinary(key) || (key.off && !expected.has(id))) {
      throw Error("所选 Key 已被移除、停用、分组或权限已变化，请检查网关。");
    }
    const list = rules(key);
    const matches = list.filter(r => overlaps(r, account));
    const current = matches[0];
    if (matches.length > 1 || !sameRule(current, expected.get(id))) {
      throw Error(key.name + " 的周限额与插件冲突，请检查网关中已有的限额。");
    }
    if (!current && list.length >= 5) throw Error(key.name + " 的限额条数已满。");
    const index = current ? list.indexOf(current) : list.length;
    const status = current ? key.usedAll?.[index] : { cost: 0 };
    return { id, name: key.name, index, before: list, status, removed: !selected.has(id) };
  });
}

function percentages(members, previous, changes, rollover) {
  const size = members.length;
  let shares = changes.shares;
  if (shares === undefined) {
    const saved = !rollover && previous;
    // 兼容 1.0 的单个百分比及已打开的旧页面。
    const oldShare = changes.share ?? saved?.share;
    if (size === 2 && oldShare !== undefined) shares = [oldShare, 100 - oldShare];
    else shares = saved?.shares ?? equalShares(size);
  }
  if (!validShares(shares, size)) throw Error("每项比例须大于 0，最多两位小数，合计为 100%。");
  return shares;
}

export function compute(week, entries, previous, changes = {}, batch) {
  if (!week?.available) throw Error("无法读取 Codex 的有效周窗口，等待网关更新。");
  if (previous && week.reset < previous.reset - 300000) throw Error("周窗口读数过旧，等待下次同步。");
  if (previous?.ledger && !batch) throw Error("用量明细不可用，已保留原来的额度。");
  const rollover = previous && Math.abs(week.reset - previous.reset) > 300000;
  const start = previous ? (rollover ? 0 : previous.start) : week.used;
  const members = entries.filter(t => !t.removed);
  const shares = percentages(members, previous, changes, rollover);
  const history = new Map(rollover ? [] : previous?.history);
  for (const t of entries) {
    const s = t.status;
    if (!s || s.unread || s.unpriced || s.resetUnknown || !Number.isFinite(s.cost) || s.cost < 0 ||
        !Number.isFinite(s.reservedCost ?? 0) || s.reservedCost < 0) {
      throw Error(t.name + " 缺少有效用量或模型价格，请检查 Magpie 的用量记录。");
    }
    if (t.removed) {
      if (s.inFlight || s.reservedCost) throw Error(t.name + " 还有请求正在结算，请稍后移除。");
      // 移除后原生计量停止。保留这段历史，再加入时只给剩余金额。
      history.set(t.id, (history.get(t.id) || 0) + s.cost);
    }
  }
  const prior = members.map(t => history.get(t.id) || 0);
  const spent = members.map((t, i) => prior[i] + t.status.cost);
  const reserved = members.map(t => t.status.reservedCost || 0);
  const ids = members.map(t => t.id);
  const activeIds = new Set(ids);
  const inactive = [...history].filter(([id]) => !activeIds.has(id));
  const removed = inactive.reduce((total, [, cost]) => total + cost, 0);
  const totalSpent = spent.reduce((total, cost) => total + cost, removed);
  const delta = week.used - start;
  const seed = changes.seed ?? (rollover ? 0 : previous?.seed ?? 0);
  if (!Number.isFinite(seed) || seed < 0 || seed > 100000000) throw Error("请输入有效的初始金额。");
  const override = overrideFor(changes.override, previous?.override, Date.now());
  const ledger = batch ? settle(week, entries, rollover ? null : previous, start, batch) : null;
  let total = week.estimate;
  let source = week.prior ? "上周估算" : "整窗估算";
  const guard = Math.min(100, Math.ceil(start + 5));
  // 其他使用者也可能触发采样上限。有本组样本时避免卡在 5%。
  const atGuard = ledger && ledger.used >= guard && !total && !seed && !previous?.total;
  const measured = ledger && measuredTotal(ledger, atGuard ? 0 : 5);
  if (measured) {
    total = measured;
    source = "按周用量校准";
  } else if (!ledger && !total && delta >= 5 && totalSpent > 0) {
    // 如果本周开始时尚无 Magpie 日志，用启用以来相同时间段的两项读数。
    total = totalSpent * 100 / delta;
    source = "按已用量推算";
  }
  if (!total && (seed || previous?.total)) {
    total = seed || previous.total;
    source = seed ? "临时预算" : "上次估算";
  }
  if (!Number.isFinite(total) || total < 0) throw Error("整窗估算异常。");

  const makeRule = values => ({
    period: "account", account: week.account, accountWindow: week.window, models: scope, ...values,
  });
  let allocation = { pool: null, caps: null, limited: false };
  if (ledger) {
    allocation = quotaBudget(total, start, shares, ids, spent, reserved, ledger, source === "临时预算");
  } else if (total) {
    allocation = allocate(total, start, week.used, shares, spent, reserved, removed);
  }
  if (!total) source = "采样中";
  const next = {
    accountId: week.id, ids, reset: week.reset, start, shares, history: [...history],
    ...(ledger && { version: 2, ledger }),
    ...(override && { override }),
    seed: source === "临时预算" ? seed : 0, total,
    rules: members.map((_, i) => {
      if (!allocation.caps) return makeRule({ usedPct: guard });
      // 0 代表不限额。旧计量已在本周份额中扣除，仅写入当前计量窗口的上限。
      const amount = allocation.caps[i] - prior[i];
      if (!Number.isFinite(amount) || amount < -1e-7) throw Error("限额换算异常，已暂停写入。");
      const exhausted = ledger && (allocation.remaining[i] <= 0.000001 || ledger.used >= 100);
      const units = exhausted ? Math.floor(amount * 10000) : Math.round(amount * 10000);
      return makeRule({ cost: Math.max(0.0001, units / 10000) });
    }),
  };
  const view = {
    source, shares, total, ...allocation, spent, reserved, inactive, prior, guard, start,
    used: ledger?.used ?? week.used, reset: week.reset, synced: Date.now(),
    override, businessUntil: business(week.plan) ? businessEnd : 0,
    ledger: ledger ? { ...ledger, cursor: undefined, seen: undefined } : null,
  };
  return { next, view };
}
