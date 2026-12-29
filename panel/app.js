const el = id => document.getElementById(id);
const amount = value => "$" + value.toLocaleString("en-US", { maximumFractionDigits: 2 });
const when = time => new Date(time).toLocaleString("zh-CN", {
  month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
});
const dark = new URLSearchParams(location.search).get("theme") === "dark";
document.documentElement.classList.toggle("dark", dark);
let data = {};
let busy = false;
let confirming = false;
let edited = false;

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
  if (!account) return;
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
  const held = new Map();
  data.ids?.forEach((id, i) => {
    usage.set(id, view.spent[i]);
    held.set(id, view.reserved[i]);
  });
  const spent = ids.map(id => usage.get(id) || 0);
  const reserved = ids.map(id => held.get(id) || 0);
  for (const id of ids) usage.delete(id);
  const removed = sum([...usage.values()]);
  const previewBudget = total > 0 && ids.length ?
    allocate(total, view?.start ?? used, used, shares, spent, reserved, removed) : null;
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
    const cap = previewBudget?.caps[i];
    row.querySelector(".cost").textContent = cap === undefined ?
      (view ? "已用 " + amount(spent[i]) : "等待采样") :
      (view ? "已用 " + amount(spent[i]) + " / " : "预计上限 ") + amount(cap);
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
    hint += "金额按 API 价估算，周重置后自动均分。";
  }
  if (data.keys.some(k => k.lan && ids.includes(k.id))) {
    hint += "使用同一把共享密钥的客户端共用这份预算。";
  }
  el("help").textContent = hint;
  notice(data.error || (!account.available ? "账号周窗口暂时不可用，请刷新。" : ""));
  const unchanged = !manual && ids.length === data.ids?.length &&
    ids.every((id, i) => id === data.ids[i] && shares[i] === view.shares[i]);
  el("save").disabled = busy || !account.available || !validShares(shares, ids.length) ||
    !el("seed").validity.valid || (data.active && (unchanged || !!data.error));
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
  const ready = data.accounts?.length > 0;
  el("state").textContent = data.error ? "待检查" : !active ? "未启用" : view?.caps ? "自动分配中" : "采样中";
  el("state").className = "badge " + (data.error || (active && !view?.caps) ? "wait" : active ? "on" : "");
  el("accountBox").hidden = !ready;
  el("budget").hidden = !ready;
  el("emergency").hidden = !active || ready;
  el("stop").hidden = !active;
  notice(data.error || (!ready ? "当前网关没有可用的 Codex 周窗口。请在登录订阅的 Magpie 网关启用插件。" : ""));
  el("foot").textContent = active && view ? "上次同步 " + when(view.synced) +
    (view.caps ? " · 每 10 分钟自动更新" : " · 每分钟检查估算") :
    "仅管理 codex/* 和 chatgpt-api/* 的周限额。";
  if (!ready) return;
  const account = el("account");
  account.replaceChildren(...data.accounts.map(a => new Option(a.label, a.id)));
  account.value = data.accountId || data.accounts.find(a => a.available)?.id || data.accounts[0].id;
  account.disabled = active || data.accounts.length === 1;
  ids = [...(data.ids || [])];
  shares = [...(view?.shares || [])];
  el("seed").value = "";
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
      ids, shares,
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
    if (!busy && !edited && !confirming && !document.activeElement?.closest("#rows") &&
        (result.revision !== data.revision || result.error !== data.error || result.view?.synced !== data.view?.synced)) {
      render(result);
    }
  } catch (error) {
    notice(error.message);
  }
}, 15000);
