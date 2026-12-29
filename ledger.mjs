// 各行的 raw 包含移出前的历史用量。points 只在订阅周百分比前进时结算，
// pending 保留尚未等到下一次读数的权重。游标与这些数字同一次提交。
const emptyLine = () => ({ raw: 0, weighted: 0, points: 0, pending: 0, factor: 1 });
const sum = (rows, field) => rows.reduce((n, row) => n + row[field], 0);

// 网关的累计金额和明细是两次独立读取。先到的明细暂存一轮，仅保留汇总。
function matchActivity(line, incoming, delta, sampled) {
  const carry = line.carry;
  delete line.carry;
  if (sampled) return incoming;
  if (!incoming) return carry;
  const needed = Math.max(0, delta - (carry?.raw || 0));
  const take = Math.min(1, needed / incoming.raw);
  if (incoming.raw - needed > 1e-7) {
    line.carry = {
      raw: incoming.raw * (1 - take), matched: incoming.matched * (1 - take),
      weight: incoming.weight * (1 - take), latest: incoming.latest,
    };
  }
  if (!take) return carry;
  return {
    raw: (carry?.raw || 0) + incoming.raw * take,
    matched: (carry?.matched || 0) + incoming.matched * take,
    weight: (carry?.weight || 0) + incoming.weight * take,
    latest: incoming.latest || carry?.latest,
  };
}

// 已经被旧版本算在成员名下的百分点，只转移一次。保留各把 Key 的
// 原始金额、待结算消费和它们之间的分摊比例。
function applyOpening(lines, start, opening) {
  const initial = start > 0 ? opening.initial : 0;
  const shared = { openingCost: opening.raw, weighted: initial, points: initial ? start : 0 };
  const missing = opening.weight - initial;
  const points = sum(lines, "points");
  const settled = sum(lines, "weighted") - sum(lines, "pending");
  if (missing <= 0 || points <= 0 || settled <= 0) {
    return { shared, moved: 0, pending: Math.max(0, missing) };
  }
  const ratio = missing / (settled + missing);
  const moved = points * ratio;
  for (const line of lines) line.points *= 1 - ratio;
  shared.weighted += missing;
  shared.points += moved;
  return { shared, moved, pending: 0 };
}

export function settle(week, entries, previous, start, batch) {
  const saved = previous?.ledger;
  const rows = new Map(saved?.rows.map(([id, line]) => [id, { ...line }]));
  const history = new Map(previous?.history);
  let approximate = saved?.approximate || batch.approximate;
  let foreign = saved?.foreign || 0;
  for (const [id, raw] of history) {
    if (!rows.has(id) && raw > 0) {
      rows.set(id, { ...emptyLine(), raw, weighted: raw, pending: raw });
      approximate = true;
    }
  }
  for (const entry of entries) {
    const line = rows.get(entry.id) || emptyLine();
    rows.set(entry.id, line);
    const since = entry.before?.[entry.index]?.since;
    if (line.since && since && since !== line.since) {
      throw Error(entry.name + " 的计量起点已变更，请检查网关限额。");
    }
    if (entry.removed) delete line.since;
    else if (since) line.since = since;
    const raw = (history.get(entry.id) || 0) + entry.status.cost;
    const delta = raw - line.raw;
    if (delta < -0.0001) throw Error(entry.name + " 的累计用量回退，请检查是否重置过该 Key 的限额。");
    const item = matchActivity(line, batch.keys.get(entry.id), delta, batch.sampled);
    if (entry.removed) delete line.carry;
    if (delta <= 0) continue;
    // 以原生累计金额的增量为准，迟到、重放或被修订的行不会再次增加已用金额。
    let matched = delta;
    if (item?.raw > 0) {
      // 只有本次读全或首轮历史抽样时才按比例放大。部分迟到的其他账号记录
      // 只能扣除其已知金额，不能让本把 Key 的整段新增消费都被排除。
      const covered = batch.sampled ? delta : Math.min(delta, item.raw);
      matched -= covered * (1 - item.matched / item.raw);
      foreign += delta - matched;
      if (item.matched > 0) {
        line.factor = item.weight / item.matched;
        line.latest = item.latest;
      }
    }
    if (!item || Math.abs(item.raw - delta) > 0.0001) approximate = true;
    const weight = matched * line.factor;
    if (!Number.isFinite(weight) || weight < 0 || !(line.factor > 0)) throw Error("校准权重无效。");
    line.raw = raw;
    line.weighted += weight;
    line.pending += weight;
  }

  const lines = [...rows.values()];
  const last = saved?.used ?? start;
  const used = Math.max(last, week.used);
  const delta = used - last;
  let outside = saved?.outside || 0;
  let other = (saved?.other || 0) + batch.other;
  let shared = saved?.shared && { ...saved.shared };
  if (!shared && batch.opening) {
    const opening = applyOpening(lines, start, batch.opening);
    shared = opening.shared;
    outside += opening.moved;
    other += opening.pending;
  }
  let unsettled = saved?.unsettled || 0;
  const weight = sum(lines, "pending") + other;
  // 额度头可能先于请求结算到达，先留一轮等待用量落盘。
  const waiting = lines.some(line => line.carry?.matched > 0);
  if (delta > 0 || unsettled > 0) {
    const change = unsettled + delta;
    if (!unsettled && (waiting || (!weight && entries.some(e => e.status.inFlight || e.status.reservedCost)))) {
      unsettled = change;
    } else if (weight > 0) {
      for (const line of lines) {
        line.points += change * line.pending / weight;
        line.pending = 0;
      }
      const publicPoints = change * other / weight;
      outside += publicPoints;
      if (shared) {
        shared.weighted += other;
        shared.points += publicPoints;
      }
      other = 0;
      unsettled = 0;
    } else {
      outside += change;
      unsettled = 0;
    }
  }
  return {
    cursor: batch.cursor, seen: Array.from(batch.seen || []),
    used, outside, other, unsettled, foreign, approximate, rows: [...rows],
    ...(shared && { shared }),
  };
}

export function measuredTotal(ledger, minPoints = 5) {
  const lines = ledger.rows.map(([, line]) => line);
  // 公共消费与成员消费共用整周分母。仅有百分比、没有金额的外部用量仍只扣余额。
  const points = sum(lines, "points") + (ledger.shared?.points || 0);
  if (points <= 0 || points < minPoints - 1e-8) return 0;
  const settled = sum(lines, "weighted") - sum(lines, "pending") + (ledger.shared?.weighted || 0);
  return settled > 0 ? settled * 100 / points : 0;
}
