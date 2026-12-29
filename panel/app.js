const el = id => document.getElementById(id);
const amount = value => "$" + value.toLocaleString("en-US", { maximumFractionDigits: value < 0.01 ? 4 : 2 });
const pct = value => Number(value.toFixed(3)) + "%";
const when = time => new Date(time).toLocaleString("zh-CN", {
  month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
});
const dark = new URLSearchParams(location.search).get("theme") === "dark";
document.documentElement.classList.toggle("dark", dark);
let data = {};
let busy = false;
let confirming = false;
let edited = false;
let ruleChanged = false;

function ruleEdit() {
  if (!ruleChanged) return undefined;
  if (!el("custom").checked) return null;
  return {
    model: el("model").value.trim().toLowerCase(), tier: el("tier").value,
    multiple: el("multiple").valueAsNumber, until: el("until").valueAsNumber,
  };
}

function renderRates(view) {
  ruleChanged = false;
  el("rates").hidden = !view?.ledger;
  if (!view?.ledger) return;
  const sync = view.rates;
  let text = sync.at ? "上次同步 Magpie 倍率表 " + when(sync.at) + "。" : "当前使用内置倍率。";
  if (sync.failed) text += "上次下载失败，将自动重试。";
  if (view.businessUntil > Date.now()) text += " Business 的 Fast 暂按 1× 计至 2026-12-31（UTC）。";
  const rule = view.override;
  const active = rule?.until > Date.now();
  if (active) text += " 临时规则优先，" + rule.model + " · " + rule.tier + " · " + rule.multiple + "×。";
  if (view.ledger.approximate) text += " 本周部分明细缺失或有修订，已按可用记录估算。";
  if (view.ledger.foreign) text += " 已排除其他账号的 " + amount(view.ledger.foreign) + " 估价。";
  if (view.ledger.shared?.openingCost) {
    text += " 加入分配前的 " + amount(view.ledger.shared.openingCost) + " 估价已计入公共用量。";
  }
  if (view.source === "按周用量校准") text += " 整周金额按标准速度折算，Key 上限按 API 估价显示。";
  el("rateStatus").textContent = text;
  el("custom").checked = active;
  el("model").value = rule?.model || "*";
  el("tier").value = rule?.tier || "priority";
  el("multiple").value = rule?.multiple ?? 1;
  el("until").value = new Date(active ? rule.until : view.reset).toISOString().slice(0, 16);
}

function detailFor(row, line, budget, index, reserved) {
  const detail = row.querySelector(".detail");
  detail.hidden = !budget?.limits;
  if (detail.hidden) return;
  const info = line?.latest;
  const text = document.createElement("strong");
  text.textContent = "已分摊 " + pct(line?.points || 0) + " / " + pct(budget.limits[index]);
  const free = budget.available[index];
  if (free !== null) text.textContent += " · 可用约 " + pct(free);
  const extra = [];
  if (line?.pending) extra.push("待校准");
  if (reserved) extra.push("预留 " + amount(reserved));
  if (info) {
    const speed = info.tier === "priority" ? "Fast" : info.tier === "ultrafast" ? "Ultrafast" : "标准";
    const rate = info.fallback ? "按估价" : speed + " " + (info.multiple ?? 1) + "×";
    extra.push("最近 " + info.model + " " + rate + (info.inferred ? "（推算）" : ""));
  }
  detail.replaceChildren(text, extra.length ? " · " + extra.join(" · ") : "");
}

function notice(text) {
  el("notice").textContent = text || "";
  el("notice").hidden = !text;
}

let ids = [];
let shares = [];
const colors = ["var(--blue)", "var(--teal)", "#b48af5", "#e59b4c", "#d6779c", "#46afda"];

function nameOf(id) {
  const row = data.keys.find(k => k.id === id);
  if (!row) return id;
  const duplicate = row.name && data.keys.some(k => k.name === row.name && k.id !== id);
  const label = duplicate ? row.name + " · " + id.slice(-6) : row.name || id;
  return row.lan ? label + "（共享密钥）" : label;
}

function drawKeys() {
  const choices = data.keys.filter(k => !ids.includes(k.id));
  const add = el("addKey");
  const prompt = new Option(choices.length ? "＋ 添加 Key" : "无可选 Key", "");
  prompt.disabled = true;
  add.replaceChildren(prompt, ...choices.map(k => new Option(nameOf(k.id), k.id)));
  add.value = "";
  add.disabled = !choices.length || ids.length >= 10000;
  el("equal").disabled = ids.length <= 1;
  el("segments").hidden = !ids.length;
  el("segments").replaceChildren();
  el("rows").replaceChildren();
  ids.forEach((id, index) => {
    const name = nameOf(id);
    const row = el("keyRow").content.firstElementChild.cloneNode(true);
    const segment = document.createElement("i");
    const color = colors[index] || "hsl(" + (index * 137 % 360) + " 62% 59%)";
    segment.style.setProperty("--key", color);
    row.style.setProperty("--key", color);
    el("segments").append(segment);
    el("rows").append(row);
    row.querySelector(".name span").textContent = name;
    row.querySelector(".name").title = name;
    const slider = row.querySelector(".slider");
    const value = row.querySelector(".ratio input");
    const remove = row.querySelector(".remove");
    slider.setAttribute("aria-label", name + " 的分配比例");
    value.setAttribute("aria-label", name + " 的百分比");
    remove.setAttribute("aria-label", "移除 " + name);
    slider.disabled = value.disabled = ids.length === 1;
    slider.oninput = () => {
      shares = changeShare(shares, index, Math.round(slider.valueAsNumber));
      change();
    };
    let initial;
    value.onfocus = () => { initial = shares; };
    value.oninput = () => {
      if (!value.validity.valid || !value.value) return;
      shares = changeShare(initial || shares, index, value.valueAsNumber);
      change();
    };
    value.onblur = () => {
      value.value = shares[index];
      preview();
    };
    remove.onclick = () => {
      ids.splice(index, 1);
      shares = resizeShares(shares, index);
      drawKeys();
      change();
    };
  });
}

function preview() {
  const account = data.accounts?.find(a => a.id === el("account").value);
  const view = data.active ? data.view : null;
  el("budget").hidden = !account?.available || (data.active && !view);
  if (!account || (data.active && !view)) return;
  const used = view?.used ?? account.used;
  const reset = view?.reset ?? account.reset;
  const manual = Number(el("seed").value) || 0;
  const total = view?.total || account.estimate || manual;
  el("used").textContent = account.available ? Number(used.toFixed(2)) + "%" : "—";
  el("bar").style.width = (account.available ? used : 0) + "%";
  el("estimateLabel").textContent = manual ? "临时预算" : view?.source || (account.prior ? "上周估算" : "整窗估算");
  el("estimate").textContent = total > 0 ? amount(total) : "待估算";
  el("reset").textContent = reset ? when(reset) : "—";
  el("seedBox").hidden = !!view?.caps || !!account.estimate;

  const usage = new Map(view?.inactive);
  const prior = new Map(view?.inactive);
  const held = new Map();
  data.ids?.forEach((id, i) => {
    usage.set(id, view.spent[i]);
    prior.set(id, view.prior[i]);
    held.set(id, view.reserved[i]);
  });
  const spent = ids.map(id => usage.get(id) || 0);
  const reserved = ids.map(id => held.get(id) || 0);
  for (const id of ids) usage.delete(id);
  const removed = sum([...usage.values()]);
  const lines = new Map(view?.ledger?.rows);
  let previewBudget;
  if (ids.length && view?.ledger) {
    previewBudget = quotaBudget(total, view.start, shares, ids, spent, reserved, view.ledger,
      !!manual || view.source === "临时预算");
  } else if (ids.length && total > 0) {
    previewBudget = allocate(total, view?.start ?? used, used, shares, spent, reserved, removed);
  }
  const usageNote = el("accountUsage");
  usageNote.hidden = !view?.ledger;
  if (view?.ledger) {
    usageNote.textContent = "公共用量约 " + pct(view.start + view.ledger.outside) +
      (view.ledger.unsettled ? " · 待归属 " + pct(view.ledger.unsettled) : "") +
      (previewBudget ? " · 参与分配 " + pct(previewBudget.pool) : "");
  }
  ids.forEach((id, i) => {
    const segment = el("segments").children[i];
    segment.style.width = shares[i] + "%";
    segment.title = nameOf(id) + " · " + shares[i] + "%";
    const row = el("rows").children[i];
    const slider = row.querySelector(".slider");
    slider.style.setProperty("--pct", shares[i] + "%");
    slider.value = shares[i];
    const input = row.querySelector(".ratio input");
    if (document.activeElement !== input) input.value = shares[i];
    const cap = previewBudget?.caps?.[i];
    row.querySelector(".cost").textContent = cap === undefined ?
      (view ? "已用 " + amount(spent[i]) : "等待采样") :
      (view ? "已用 " + amount(spent[i]) + " / " : "预计上限 ") + amount(cap);
    if (prior.get(id) && cap !== undefined) {
      row.querySelector(".cost").textContent += " · 当前原生上限 " + amount(Math.max(0.0001, cap - prior.get(id)));
    }
    detailFor(row, lines.get(id), previewBudget, i, reserved[i]);
  });
  const removedKeys = data.ids?.filter(id => !ids.includes(id)) || [];
  el("changeNote").hidden = !removedKeys.length;
  el("changeNote").textContent = "保存后，" + removedKeys.map(nameOf).join("、") +
    " 将解除插件的周限额，本周已用金额仍会扣除。";
  let hint;
  if (!ids.length) {
    hint = data.keys.length ? "点击「添加 Key」选择参与分配的网关密钥。" : "请先在网关中启用普通 Key 或默认共享密钥。";
  } else if (!total) {
    const threshold = view?.guard ?? Math.min(100, Math.ceil(used + 5));
    hint = "先共用额度，分别记账。账号用到 " + threshold +
      "% 时若仍无估算，参与的 Key 会暂停。有估算后按比例分配，扣除各自已用量。";
  } else {
    hint = previewBudget.limited ? "已用和预留金额无法转出，实际限额已按余额调整。" :
      (ids.length > 2 ? "调整比例时，优先从最后一项补差。" : "");
    hint += view?.ledger ? "按实际周用量和请求权重估算，金额为 API 估价。周重置后自动均分。" :
      "金额按 API 价估算，周重置后自动均分。";
  }
  if (view && !view.ledger) hint += "当前网关缺少增量明细，沿用旧版金额分配。";
  if (data.keys.some(k => k.lan && ids.includes(k.id))) {
    hint += "使用同一把共享密钥的客户端共用这份预算。";
  }
  el("help").textContent = hint;
  const custom = el("custom").checked;
  el("ruleFields").hidden = el("ruleHint").hidden = !custom;
  const rule = ruleEdit();
  const invalid = rule && (rule.until <= Date.now() || !/^(\*|[a-z0-9][a-z0-9._-]{0,79})$/.test(rule.model) ||
    el("ruleFields").querySelector(":invalid"));
  notice(data.error || (!account.available ? "账号周窗口暂时不可用，请刷新。" :
    invalid ? "请检查临时规则的模型、倍率和截止时间。" : ""));
  const unchanged = !manual && !ruleChanged && ids.length === data.ids?.length &&
    ids.every((id, i) => id === data.ids[i] && shares[i] === view.shares[i]);
  el("save").disabled = busy || !account.available || !validShares(shares, ids.length) ||
    !el("seed").validity.valid || !!invalid || (data.active && (unchanged || !!data.error));
  el("save").textContent = data.active ? "保存分配" : "启用分配";
}

function render(result) {
  data = result;
  edited = false;
  confirming = false;
  el("stop").textContent = "解除分配";
  el("emergency").textContent = "解除分配";
  const active = data.active;
  const view = data.view;
  const ready = data.accounts?.length > 0 && (!active || !!view);
  el("state").textContent = data.error ? "待检查" : !active ? "未启用" : view?.caps ? "自动分配中" : "采样中";
  el("state").className = "badge " + (data.error || (active && !view?.caps) ? "wait" : active ? "on" : "");
  el("accountBox").hidden = !ready;
  el("budget").hidden = !ready;
  el("emergency").hidden = !active || ready;
  el("stop").hidden = !active;
  notice(data.error || (!ready ? "当前网关没有可用的 Codex 周窗口。请在登录订阅的 Magpie 网关启用插件。" : ""));
  el("foot").textContent = active && view ? "上次同步 " + when(view.synced) +
    (view.caps ? " · 每分钟自动校准" : " · 每分钟检查估算") :
    "仅管理 codex/* 和 chatgpt-api/* 的周限额。";
  if (!ready) return;
  const account = el("account");
  account.replaceChildren(...data.accounts.map(a => new Option(a.label, a.id)));
  account.value = data.accountId || data.accounts.find(a => a.available)?.id || data.accounts[0].id;
  account.disabled = active || data.accounts.length === 1;
  ids = [...(data.ids || [])];
  shares = [...(view?.shares || [])];
  el("seed").value = "";
  renderRates(view);
  drawKeys();
  preview();
}

async function request(path, payload) {
  const response = await fetch("./" + path, {
    method: payload ? "POST" : "GET",
    headers: { "X-Week-Session": session, "Content-Type": "application/json" },
    body: payload ? JSON.stringify(payload) : undefined,
    cache: "no-store",
  });
  const result = await response.json();
  if (!response.ok) throw Error(result.error || "本次操作失败，请刷新。");
  return result;
}

async function submit(action) {
  if (busy) return;
  busy = true;
  const inputs = Array.from(document.querySelectorAll("input:enabled,select:enabled,#equal:enabled,.remove"));
  for (const control of inputs) control.disabled = true;
  for (const id of ["save", "stop", "emergency", "refresh"]) el(id).disabled = true;
  try {
    const result = action ? await request("apply", {
      action, revision: data.revision, accountId: el("account").value,
      ids, shares, override: ruleEdit(),
      seed: el("seedBox").hidden ? undefined : Number(el("seed").value),
    }) : await request("refresh");
    busy = false;
    for (const control of inputs) control.disabled = false;
    render(result);
  } catch (error) {
    for (const control of inputs) control.disabled = false;
    notice(error.message);
    el("state").textContent = "待检查";
    el("state").className = "badge wait";
    el("save").disabled = false;
  } finally {
    busy = false;
    for (const id of ["stop", "emergency", "refresh"]) el(id).disabled = false;
  }
}

function change() {
  edited = true;
  confirming = false;
  el("stop").textContent = "解除分配";
  preview();
}

el("seed").oninput = change;
el("rates").oninput = () => { ruleChanged = true; change(); };
el("addKey").onchange = () => {
  const id = el("addKey").value;
  if (!id || ids.includes(id)) return;
  ids.push(id);
  shares = resizeShares(shares);
  drawKeys();
  change();
};
el("account").onchange = () => { el("seed").value = ""; change(); };
el("equal").onclick = () => { shares = equalShares(ids.length); change(); };
el("save").onclick = () => submit("save");
el("refresh").onclick = () => submit();
for (const id of ["stop", "emergency"]) {
  el(id).onclick = () => {
    if (confirming) return submit("release");
    confirming = true;
    el(id).textContent = "确认解除";
    notice("将移除全部参与 Key 的插件周限额。再次点击确认。");
    setTimeout(() => {
      if (!confirming) return;
      confirming = false;
      el(id).textContent = "解除分配";
      notice(data.error);
    }, 6000);
  };
}
submit();
setInterval(async () => {
  if (busy || edited || confirming || document.hidden || !data.active) return;
  try {
    const result = await request("status");
    if (!busy && !edited && !confirming && !document.activeElement?.closest("#rows, #ruleFields") &&
        (result.revision !== data.revision || result.error !== data.error || result.view?.synced !== data.view?.synced)) {
      render(result);
    }
  } catch (error) {
    notice(error.message);
  }
}, 15000);
