(async () => {
  const { dark } = await window.magpie.ready;
  const options = await window.magpie.options.get();
  const port = Number(options?.port) || 3597;
  const root = window.magpie.service || "http://127.0.0.1:" + port + "/";
  const url = new URL(root, location.href);
  url.searchParams.set("theme", dark ? "dark" : "light");
  location.replace(url.href);
})().catch(() => {
  document.querySelector("#message").textContent = "请重新打开插件页，检查插件宿主是否已启动。";
});
