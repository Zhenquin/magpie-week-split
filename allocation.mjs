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
  const weights = shares.map(points);
  if (even(weights)) weights.fill(1);
  const floors = spent.map((cost, i) => Math.ceil((cost + reserved[i]) * 100 - 1e-8));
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
  return { pool: units / 100, caps: caps.map(n => n / 100), limited: flexible.length < shares.length };
}
