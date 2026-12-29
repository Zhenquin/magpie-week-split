import fs from "node:fs";
import path from "node:path";
import os from "node:os";

// Magpie v0.1.7926 internal/catalog/catalog.go 的订阅倍率，加上 GPT-6.3 Astra。
const bundled = {
  "gpt-6.3-astra/priority": 2,
  "gpt-6.2-astra/priority": 2, "gpt-6.2-sol/priority": 2,
  "gpt-6.1-sol/priority": 2.5, "gpt-6.1-terra/priority": 2.5,
  "gpt-6-astra/priority": 2.5, "gpt-6-sol/priority": 2.5, "gpt-6-luna/priority": 2.5,
  "gpt-6.2-astra/ultrafast": 6, "gpt-6.2-sol/ultrafast": 6,
  "gpt-6-astra/ultrafast": 8, "gpt-6.1-sol/ultrafast": 8,
};
const upstream = "https://raw.githubusercontent.com/yetone/magpie/HEAD/internal/catalog/catalog.go";
const day = 86_400_000;
export const businessEnd = Date.parse("2027-01-01T00:00:00Z");
const modelPattern = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const tiers = ["priority", "ultrafast"];

function validMultiple(n) {
  return Number.isFinite(n) && n >= 0.1 && n <= 32;
}

function validTable(table) {
  if (!table || typeof table !== "object" || Array.isArray(table)) return false;
  const pairs = Object.entries(table);
  return pairs.length >= 5 && pairs.length <= 512 && pairs.every(([key, value]) => {
    const parts = key.split("/");
    return parts.length === 2 && modelPattern.test(parts[0]) && tiers.includes(parts[1]) && validMultiple(value);
  });
}

// 仅读取限定格式的数据。上游结构变化时整表拒收，沿用最近一次成功的缓存。
export function parseRates(text) {
  const table = {};
  const block = text.match(/^var planTierTimes\s*=\s*map\[\[2\]string\]float64\s*\{([^]*?)^\}/m);
  if (!block) throw Error("上游未找到倍率表");
  const content = block[1].replace(/\/\/[^\n]*/g, "");
  const rest = content.replace(/\{\s*"([a-z0-9_.-]+)"\s*,\s*"(priority|ultrafast)"\s*\}\s*:\s*(\d+(?:\.\d+)?)\s*,/g,
    (_, model, tier, amount) => {
      const key = model + "/" + tier;
      if (Object.hasOwn(table, key)) throw Error("重复的订阅倍率");
      table[key] = Number(amount);
      return "";
    });
  if (rest.trim() || !validTable(table)) throw Error("上游倍率格式已变化");
  return table;
}

async function download(fetcher) {
  const response = await fetcher(upstream, {
    signal: AbortSignal.timeout(12_000), redirect: "error",
  });
  if (!response.ok || !response.body) throw Error("无法获取上游倍率");
  const bytes = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > 1024 * 1024) throw Error("上游文件过大");
    bytes.push(chunk);
  }
  return parseRates(Buffer.concat(bytes).toString("utf8"));
}

export function rateStore(dir, fetcher = fetch) {
  const file = path.join(dir, "week-split-rates.json");
  let cache = {};
  try {
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    if (validTable(saved.table) && Number.isFinite(saved.at) && saved.at <= Date.now()) cache = saved;
  } catch { /* 首次启动及缓存不可读时使用内置值。 */ }
  let table = { ...bundled, ...cache.table };
  let due = (cache.at || 0) + day;
  let failed = false;
  let models = {};
  let catalogStamp;
  let nextCatalog = 0;
  const files = [
    path.resolve(dir, "../cache/magpie/models.json"),
    path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "magpie", "models.json"),
    path.resolve(dir, "../../.cache/magpie/models.json"),
  ];

  async function loadCatalog() {
    if (Date.now() < nextCatalog) return;
    nextCatalog = Date.now() + 10 * 60_000;
    for (const file of new Set(files)) {
      try {
        const stat = await fs.promises.stat(file);
        const stamp = file + ":" + stat.mtimeMs;
        if (stamp === catalogStamp) return;
        if (stat.size > 64 * 1024 * 1024) continue;
        const listing = JSON.parse(await fs.promises.readFile(file, "utf8")).openai?.models;
        if (!listing) continue;
        models = Object.fromEntries(Object.entries(listing).map(([id, info]) => [id, info.cost]));
        catalogStamp = stamp;
        return;
      } catch { /* 在其他常见缓存路径继续查找。 */ }
    }
  }

  async function sync() {
    if (Date.now() < due) return;
    due = Date.now() + day;
    const tmp = file + ".tmp-" + process.pid;
    try {
      const next = { table: await download(fetcher), at: Date.now() };
      await fs.promises.writeFile(tmp, JSON.stringify(next), { mode: 0o600 });
      await fs.promises.rename(tmp, file);
      cache = next;
      table = { ...bundled, ...cache.table };
      failed = false;
    } catch {
      failed = true;
      await fs.promises.unlink(tmp).catch(() => {});
    }
  }

  return {
    loadCatalog, sync,
    current: () => ({ table, models, at: cache.at || 0, failed }),
  };
}

export function business(plan) {
  return /^(?:self_serve_business(?:_|$)|(?:chatgpt[ -])?(?:business|team)(?:[ _-]|$))/i.test(plan || "");
}

export function overrideFor(value, previous, now) {
  if (value === undefined) return previous;
  if (value === null) return null;
  const { model, tier, multiple, until } = value;
  if (typeof model !== "string" || !(model === "*" || modelPattern.test(model)) ||
      !tiers.includes(tier) || !validMultiple(multiple) || !Number.isSafeInteger(until) || until <= now) {
    throw Error("请检查临时规则的模型、速度、倍率和结束日期。");
  }
  return { model, tier, multiple, until, from: now };
}

function standardCost(row, price) {
  if (!price) return 0;
  const input = row.in || 0, output = row.out || 0;
  const cached = row.cache_read || 0, written = row.cache_write || 0;
  const prompt = input + cached + written;
  let flat = price;
  let lower = 0;
  for (const tier of Array.isArray(price.tiers) ? price.tiers : []) {
    if (tier.tier?.type && tier.tier.type !== "context") continue;
    const above = tier.above ?? tier.tier?.size;
    if (prompt > above && above > lower) {
      lower = above;
      flat = { ...price, ...tier };
    }
  }
  if ((cached && !Number.isFinite(flat.cache_read)) || (written && !Number.isFinite(flat.cache_write))) return 0;
  const cost = (input * flat.input + output * flat.output +
    cached * (flat.cache_read ?? 0) + written * (flat.cache_write ?? 0)) / 1e6;
  return Number.isFinite(cost) && cost > 0 ? cost : 0;
}

export function weightOf(row, plan, rates, override) {
  const model = String(row.served || row.model || "").trim().toLowerCase().split("/").pop();
  const delivered = String(row.tier_served || "").trim().toLowerCase();
  let tier = delivered && delivered !== "auto" ? delivered : String(row.tier_sent || "").trim().toLowerCase();
  if (tier === "fast") tier = "priority";
  if (!tiers.includes(tier)) {
    const fallback = !["", "default", "standard", "auto"].includes(tier);
    return { model, tier: fallback ? tier : "standard", weight: row.cost, factor: 1, fallback };
  }
  const at = Date.parse(row.t);
  const key = model + "/" + tier;
  let multiple = rates.table[key];
  if (tier === "priority" && business(plan) && at < businessEnd) multiple = 1;
  if (override && override.from <= at && at < override.until && override.tier === tier &&
      (override.model === "*" || override.model === model)) multiple = override.multiple;
  const result = { model, tier, multiple, inferred: !delivered || delivered === "auto" };
  if (!multiple) return { ...result, weight: row.cost, factor: 1, fallback: true };
  // 优先用当地模型目录的标准价消除 API 的速度加价，再应用订阅倍率。
  let base = standardCost(row, rates.models?.[model]);
  if (!base && bundled[key]) {
    result.inferred = true;
    const apiRate = tier === "priority" ? 2 :
      model.startsWith("gpt-6.2-") && at < Date.parse("2027-03-01T08:00:00Z") ? 3 : 6;
    base = row.cost / apiRate;
  }
  if (!base) return { ...result, weight: row.cost, factor: 1, fallback: true };
  const weight = base * multiple;
  if (!(weight > 0) || !Number.isFinite(weight)) return { ...result, weight: row.cost, factor: 1, fallback: true };
  return { ...result, weight, factor: weight / row.cost };
}
