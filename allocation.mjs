// 这段纯计算同时供页面预览和后台保存使用。比例精确到 0.01%，金额以美分分配。
const sum = values => values.reduce((a, b) => a + b, 0);
const points = share => Math.round(share * 100);

// 最大余数法：除不尽时，按照余数大小分配剩余单位，保证合计准确。
function apportion(units, weights) {
  const total = sum(weights);
  const raw = weights.map(w => units * w / total);
  const result = raw.map(Math.floor);
  const order = raw.map((v, i) => ({ i, remainder: v - result[i] }));
  order.sort((a, b) => b.remainder - a.remainder);
  const left = units - sum(result);
  for (let i = 0; i < left; i++) result[order[i].i]++;
  return result;
}

export function equalShares(count) {
  if (!count) return [];
  if (count > 10000) throw Error("每把 Key 至少分配 0.01%。");
  return apportion(10000, Array(count).fill(1)).map(n => n / 100);
}

export function validShares(shares, count) {
  return Array.isArray(shares) && count > 0 && shares.length === count &&
    shares.every(n => Number.isFinite(n) && n > 0 && n === points(n) / 100) &&
    sum(shares.map(points)) === 10000;
}

export function changeShare(shares, index, value) {
  if (shares.length <= 1) return equalShares(shares.length);
  const values = shares.map(points);
  const desired = Math.max(1, Math.min(points(value), 10000 - values.length + 1));
  let change = values[index] - desired;
  values[index] = desired;
  // 优先由最后一项补差，方便从第一行开始依次输入精确比例。
  for (let j = values.length - 1; j >= 0 && change; j--) {
    if (j === index) continue;
    const adjustment = Math.max(change, 1 - values[j]);
    values[j] += adjustment;
    change -= adjustment;
  }
  return values.map(n => n / 100);
}

function even(weights) {
  return Math.max(...weights) - Math.min(...weights) <= 1;
}

export function resizeShares(shares, removeIndex = -1) {
  const add = removeIndex < 0;
  const remaining = shares.map(points).filter((_, i) => i !== removeIndex);
  const count = remaining.length + (add ? 1 : 0);
  if (count > 10000) throw Error("每把 Key 至少分配 0.01%。");
  if (count <= 1 || even(remaining)) return equalShares(count);
  // 新 Key 先分得 1/n，其他 Key 尽量保留原来的相对比例。
  const added = add ? Math.round(10000 / count) : 0;
  const values = apportion(10000 - added, remaining);
  if (add) values.push(added);
  for (let i = 0; i < count; i++) {
    if (values[i] > 0) continue;
    values[values.indexOf(Math.max(...values))]--;
    values[i] = 1;
  }
  return values.map(n => n / 100);
}

export function allocate(total, start, used, shares, spent, reserved, removed) {
  const available = total * (100 - used) / 100;
  const pool = Math.max(0, Math.min(total * (100 - start) / 100 - removed, sum(spent) + available));
  const units = Math.round(pool * 100);
  const floors = spent.map((cost, i) => Math.ceil((cost + reserved[i]) * 100 - 1e-8));
  const { caps, limited } = distribute(units, shares, floors);
  return { pool: units / 100, caps: caps.map(n => n / 100), limited };
}

function distribute(units, shares, floors) {
  const weights = shares.map(points);
  if (even(weights)) weights.fill(1);
  const caps = floors.slice();
  // 已花费或正在使用的预算无法转出。先保留这些金额，再按剩余 Key 的比例分配。
  const order = weights.map((_, i) => i);
  order.sort((a, b) => floors[b] / weights[b] - floors[a] / weights[a]);
  let remaining = units;
  let weight = sum(weights);
  const flexible = [];
  for (const i of order) {
    if (remaining * weights[i] < floors[i] * weight) {
      remaining -= floors[i];
      weight -= weights[i];
    } else {
      flexible.push(i);
    }
  }
  if (flexible.length) {
    flexible.sort((a, b) => a - b);
    const split = apportion(remaining, flexible.map(i => weights[i]));
    flexible.forEach((i, j) => { caps[i] = split[j]; });
  }
  return { caps, limited: flexible.length < shares.length };
}

// 先分配账号的百分点，最后把每把 Key 的剩余份额换算成原生 API 金额。
// 已结算的金额直接保留，切换速度档位不会把旧消费按新倍率重算。
export function quotaBudget(total, start, shares, ids, spent, reserved, ledger, temporary) {
  const all = new Map(ledger.rows);
  const lines = ids.map(id => {
    const line = all.get(id) || { points: 0, pending: 0, factor: 1 };
    all.delete(id);
    return line;
  });
  const perPoint = total / 100;
  const pending = line => perPoint ? line.pending / perPoint : 0;
  const removed = sum([...all.values()].map(line => line.points + pending(line)));
  const outside = ledger.outside + ledger.unsettled + (perPoint ? ledger.other / perPoint : 0);
  const pool = Math.max(0, 100 - start - outside - removed);
  const scale = 1_000_000;
  const floors = lines.map((line, i) => {
    const held = perPoint ? reserved[i] * line.factor / perPoint : 0;
    return Math.ceil((line.points + pending(line) + held) * scale - 1e-8);
  });
  const result = distribute(Math.round(pool * scale), shares, floors);
  const limits = result.caps.map(n => n / scale);
  const remaining = lines.map((line, i) => Math.max(0, limits[i] - line.points - pending(line)));
  const caps = total ? lines.map((line, i) => {
    const floor = spent[i] + reserved[i];
    if (remaining[i] <= 1 / scale || ledger.used >= 100) return floor;
    // 样本不足时，避免一次滞后的周读数反而放大原生限额。
    const excess = ledger.used - start < 5 ?
      Math.max(0, (line.weighted || 0) - line.pending - line.points * perPoint) : 0;
    const raw = spent[i] + (remaining[i] * perPoint - excess) / line.factor;
    return Math.max(floor, Math.round(raw * 10000) / 10000);
  }) : null;
  if (temporary && caps) {
    // 用户手填的临时预算是 API 金额上限，在采样完成前继续遵守它。
    const inactive = sum([...all.values()].map(line => line.raw));
    const provisional = allocate(total, start, ledger.used, shares, spent, reserved, inactive);
    caps.forEach((value, i) => { caps[i] = Math.min(value, provisional.caps[i]); });
  }
  const available = remaining.map((n, i) => {
    if (!caps) return null;
    const free = caps[i] - spent[i] - reserved[i];
    return Math.max(0, Math.min(n, free * lines[i].factor / perPoint));
  });
  return { pool, limits, remaining, available, caps, limited: result.limited };
}
