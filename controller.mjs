import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { isDeepStrictEqual } from "node:util";
import { accounts, compute, ordinary, rules, sameRule, targets } from "./budget.mjs";
import { activityReader, CatchingUp } from "./feed.mjs";
import { rateStore } from "./rates.mjs";

const keyPath = "admin/gateway-keys";
const minute = 60_000;
const managementError = "请在网关为一把单独的管理 Key 开启本机管理权限，再刷新此页。";

function readFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw Error("无法读取 " + path.basename(file) + "，请检查文件格式与权限。");
  }
}

export function gateway(dir, port) {
  function adminKey() {
    if (process.env.MAGPIE_ADMIN_KEY) return process.env.MAGPIE_ADMIN_KEY.trim();
    const list = readFile(path.join(dir, "caller-keys.json"), []);
    const local = list.find(k => !k.off && k.admin === "local" && k.secret);
    if (!local) throw Error(managementError);
    return local.secret;
  }

  return async (endpoint, payload) => {
    const key = adminKey();
    return new Promise((resolve, reject) => {
      const req = http.request({
        hostname: "127.0.0.1", port, path: "/v1/magpie/" + endpoint,
        method: payload ? "POST" : "GET",
        headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      }, res => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", chunk => { data += chunk; });
        res.on("error", reject);
        res.on("end", () => {
          if (res.statusCode === 401 || res.statusCode === 403) return reject(Error(managementError));
          if (res.statusCode !== 200) {
            const error = Error("网关返回 HTTP " + res.statusCode + "，请检查密钥与限额。");
            error.status = res.statusCode;
            return reject(error);
          }
          try {
            resolve(JSON.parse(data));
          } catch {
            reject(Error("网关未返回有效数据。"));
          }
        });
      });
      req.on("error", () => reject(Error("无法连接本机 Magpie 网关，请确认网关已启动。")));
      req.setTimeout(20000, () => req.destroy());
      req.end(payload ? JSON.stringify(payload) : undefined);
    });
  };
}

export function controller(dir, api, prices = rateStore(dir)) {
  const file = path.join(dir, "week-split.json");
  function load() {
    const state = readFile(file, {});
    const config = state.config;
    if (config?.version != null && (config.version !== 2 || !config.ledger?.cursor)) {
      throw Error("分配状态版本不兼容或缺少游标，已暂停写入。");
    }
    return state;
  }
  const activity = activityReader(api);
  function backupV1() {
    try {
      fs.copyFileSync(file, path.join(dir, "week-split.v1.bak.json"), fs.constants.COPYFILE_EXCL);
    } catch (error) {
      if (error.code !== "EEXIST") throw Error("无法备份旧版分配状态，已暂停升级。");
    }
  }
  function save(data) {
    const tmp = file + ".tmp-" + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  const getKeys = async () => (await api(keyPath)).keys;
  const update = async (id, index, limit) => {
    const response = await api(keyPath + "/limit-key", { key: id, index, limit });
    return response.keys;
  };

  // 保存所选 Key 变更前的规则。网关只支持逐把写入，异常或宿主重启时先恢复。
  async function recover(state) {
    if (state.releasing) return finishRelease(state);
    if (!state.pending) return state;
    const keys = await getKeys();
    for (const item of [...state.pending].reverse()) {
      const key = keys.find(k => k.id === item.id);
      if (!key || !ordinary(key)) continue;
      const list = rules(key);
      if (isDeepStrictEqual(list, item.before)) continue;
      // 保留其他管理端在此期间作出的变更，只回滚仍与本次写入一致的条目。
      if (!matches(list, item)) continue;
      const old = item.before[item.index] || null;
      // 恢复已移除的规则时 Magpie 只能在末尾追加。
      if (!item.after && item.index !== list.length) throw Error("请检查网关 Key 的限额顺序。");
      await update(item.id, item.index, old);
    }
    delete state.pending;
    save(state);
    return state;
  }

  function matches(list, item) {
    const expected = item.before.slice();
    if (item.after) {
      if (!sameRule(list[item.index], item.after)) return false;
      expected[item.index] = list[item.index];
    } else {
      expected.splice(item.index, 1);
    }
    return isDeepStrictEqual(list, expected);
  }

  // 删除一条原生限额会结束其计量，失败重试时仅继续处理尚未移除的项。
  async function finishRelease(state) {
    let keys = await getKeys();
    for (const item of state.releasing) {
      const key = keys.find(k => k.id === item.id);
      if (!key || !ordinary(key)) continue;
      const list = rules(key);
      const original = item.before[item.index];
      const index = list.findIndex(r => sameRule(r, original) && r.since === original.since);
      if (index < 0) continue;
      keys = await update(key.id, index, null);
      const row = keys.find(k => k.id === item.id);
      if (row && rules(row).some(r => sameRule(r, original))) throw Error("解除限额失败，将在下次同步重试。");
    }
    const complete = { config: state.config };
    save(complete);
    return complete;
  }

  async function commit(state, entries, next) {
    const byId = new Map(next?.ids.map((id, i) => [id, next.rules[i]]));
    const changes = entries.map(t => ({
      id: t.id, index: t.index, before: t.before, after: byId.get(t.id) ?? null,
    })).filter(item => !sameRule(item.before[item.index], item.after));
    if (!changes.length && isDeepStrictEqual(state.config, next)) return;
    const pending = changes.filter(item => item.after);
    const releasing = changes.filter(item => !item.after);
    // 先收紧出让方的限额，再扩大接收方的限额。
    const change = item => (item.after.cost || 0) - (item.before[item.index]?.cost || 0);
    pending.sort((a, b) => change(a) - change(b));
    if (pending.length) save({ ...state, pending });
    try {
      let keys = changes.length ? await getKeys() : [];
      for (const item of [...pending, ...releasing]) {
        const key = keys.find(k => k.id === item.id);
        if (!key || !ordinary(key) || !isDeepStrictEqual(rules(key), item.before)) {
          throw Error("操作期间网关限额已变化，请刷新后再试。");
        }
        if (!item.after) {
          const status = key.usedAll?.[item.index];
          const original = entries.find(t => t.id === item.id);
          if (next && (status?.inFlight || status?.reservedCost || status?.cost !== original.status.cost)) {
            throw Error("待移除的 Key 有新用量，请刷新后再试。");
          }
          continue;
        }
        keys = await update(item.id, item.index, item.after);
        const row = keys.find(k => k.id === item.id);
        if (!row || !matches(rules(row), item)) throw Error("网关保存结果与预期不符。");
      }
      save(releasing.length ? { config: next, releasing } : { config: next });
    } catch (error) {
      await recover(load());
      throw error;
    }
    if (releasing.length) {
      // 新配置已经提交，解除旧限额失败时也应令旧页面的编辑失效。
      try {
        await finishRelease({ config: next, releasing });
      } catch (error) {
        revision++;
        throw error;
      }
    }
  }

  let last = null;
  let lastError = "";
  let revision = 0;
  let nextCheck = 0;
  let nextFullRead = 0;

  async function readAccounts(config, background, now) {
    // kept=1 保留整窗估算，直接使用 Magpie 从请求响应等来源更新的额度。
    if (background && config?.total && now < nextFullRead) {
      const cached = accounts((await api("quotas?kept=1")).data);
      if (cached.some(card => card.id === config.accountId && card.available)) return cached;
    }
    const cards = accounts((await api("quotas")).data);
    nextFullRead = now + 10 * minute;
    return cards;
  }

  async function refresh(command, background) {
    const started = Date.now();
    const state = await recover(load());
    const config = state.config;
    if (command && command.revision !== revision) throw Error("设置已经更新，请刷新后再操作。");
    if (command?.action === "release" && config) {
      // 网关中已删除的 Key、或由用户另行修改的规则不再归本插件管理。
      const keys = await getKeys();
      const entries = [];
      for (const [i, id] of config.ids.entries()) {
        const key = keys.find(k => k.id === id);
        if (!key || !ordinary(key)) continue;
        const before = rules(key);
        const index = before.findIndex(r => sameRule(r, config.rules[i]));
        if (index >= 0) entries.push({ id, before, index });
      }
      await commit(state, entries, null);
      revision++;
      last = null;
      nextCheck = 0;
      return refresh();
    }
    const keys = await getKeys();
    const cards = await readAccounts(config, background, started);
    const choices = {
      accounts: cards.map(({ id, label, used, reset, available, estimate, prior }) =>
        ({ id, label, used, reset, available, estimate, prior })),
      keys: keys.filter(k => ordinary(k) && (!k.off || config?.ids.includes(k.id)))
        .map(({ id, name, lan }) => ({ id, name, lan })),
    };
    if (!config && !command) {
      last = { ...choices, active: false };
      return;
    }
    if (command && command.action !== "save") throw Error("未知操作，请刷新。");
    const candidates = cards.filter(c => c.id === (config?.accountId ?? command?.accountId));
    if (candidates.length > 1) throw Error("检测到重复的订阅账号，请检查 Magpie 中的账号列表。");
    const week = candidates[0];
    if (!week?.available) throw Error("找不到可用的 Codex 周窗口。请在持有订阅的网关上打开此插件。");
    if (config && command?.accountId && command.accountId !== config.accountId) {
      throw Error("订阅账号已变化，请重新打开页面。");
    }
    // 额度查询可能刚刚推进了账号窗口，跨周时重新获取新窗口的原生累计。
    const currentKeys = config && week.reset > config.reset + 300_000 ? await getKeys() : keys;
    const entries = targets(currentKeys, command?.ids ?? config?.ids, week.account, config);
    await prices.loadCatalog();
    const rates = prices.current();
    const batch = await activity(week, entries, config, rates);
    const { next, view } = compute(week, entries, config, command ?? {}, batch);
    view.rates = { at: rates.at, failed: rates.failed };
    if (config && !config.ledger && next.ledger) backupV1();
    await commit(state, entries, next);
    if (command || config?.reset !== next.reset) revision++;
    last = { ...choices, active: true, ids: next.ids, accountId: next.accountId, view };
    nextCheck = Math.min(week.reset + 1000, started + minute);
  }

  let queue = Promise.resolve();
  function run(command, background = false) {
    const task = queue.then(async () => {
      try {
        if (background && Date.now() < nextCheck) return;
        const state = load();
        if (background && !state.config && !state.pending && !state.releasing) return;
        await refresh(command, background);
        lastError = "";
      } catch (error) {
        lastError = error.message;
        nextCheck = Date.now() + (error instanceof CatchingUp ? 5000 : minute);
        nextFullRead = 0;
        if (command) throw error;
      }
      return snapshot();
    });
    queue = task.catch(() => {});
    return task;
  }

  function snapshot() {
    try {
      const { config } = load();
      return { ...last, active: !!config, revision, error: lastError };
    } catch (error) {
      return { revision, error: error.message };
    }
  }
  function checkDelay() {
    const remaining = nextCheck - Date.now();
    return remaining > 0 ? Math.min(remaining, minute) : 15_000;
  }

  return { run, snapshot, checkDelay };
}
