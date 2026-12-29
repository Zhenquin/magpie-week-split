import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { controller, gateway } from "./controller.mjs";
import { rateStore } from "./rates.mjs";

const read = file => fs.readFileSync(new URL(file, import.meta.url), "utf8");

export function service(app) {
  const token = randomBytes(32).toString("hex");
  const page = read("panel/index.html")
    .replace("/*STYLE*/", () => read("panel/style.css"))
    .replace("/*ALLOCATION*/", () => read("allocation.mjs"))
    .replace("/*SCRIPT*/", () => read("panel/app.js"))
    .replace("SESSION_TOKEN", token);

  const server = createServer(async (req, res) => {
    const port = server.address().port;
    const json = (code, value) => {
      res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(value));
    };
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (req.headers.host !== "127.0.0.1:" + port) return json(403, {});
    const path = req.url.split("?")[0];
    if (path === "/" && req.method === "GET") {
      const nonce = randomBytes(18).toString("base64");
      const policy = [
        "default-src 'none'", "style-src 'unsafe-inline'", "script-src 'nonce-" + nonce + "'",
        "connect-src 'self' http://127.0.0.1:" + port,
        "base-uri 'none'", "form-action 'none'",
        "frame-ancestors 'self' wails: http://wails.localhost https://wails.localhost",
      ];
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": policy.join("; "),
      });
      return res.end(page.replace("PAGE_NONCE", nonce));
    }
    if (req.headers.origin === "null") {
      res.setHeader("Access-Control-Allow-Origin", "null");
      res.setHeader("Access-Control-Allow-Headers", "content-type, x-week-session");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST");
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      return res.end();
    }
    if (req.headers["x-week-session"] !== token) return json(401, { error: "服务已重启，请重新打开页面。" });
    try {
      if (req.method === "GET" && path === "/status") return json(200, app.snapshot());
      if (req.method === "GET" && path === "/refresh") return json(200, await app.run());
      if (req.method !== "POST" || path !== "/apply") return json(404, {});
      let body = "";
      req.setEncoding("utf8");
      for await (const part of req) {
        body += part;
        if (body.length > 1024 * 1024) return json(413, {});
      }
      const { action, revision, ids, accountId, shares, share, seed, override } = JSON.parse(body);
      return json(200, await app.run({ action, revision, ids, accountId, shares, share, seed, override }));
    } catch (error) {
      return json(400, { error: error.message });
    }
  });
  return server;
}

let starting;
async function start(port) {
  // Magpie 的插件宿主以当前配置目录启动，管理请求始终发往回环地址。
  const dir = process.cwd();
  const gatewayPort = Number(process.env.MAGPIE_ADDR?.match(/:(\d+)$/)?.[1]) || 3425;
  const prices = rateStore(dir);
  const app = controller(dir, gateway(dir, gatewayPort), prices);
  const server = service(app);
  await new Promise((resolve, reject) => {
    let retryDelay = 0;
    const listen = () => server.listen(port, "127.0.0.1");
    function onError(error) {
      if (error.code !== "EADDRINUSE") {
        if (!retryDelay) return reject(error);
        starting = undefined;
        console.error("magpie-week-split: 重试失败", error.message);
        return;
      }
      // 旧宿主仍在处理请求时，先让新宿主完成加载，后台等待原端口释放。
      if (!retryDelay) {
        console.warn(`magpie-week-split: 端口 ${port} 忙，正在后台重试`);
        resolve();
      }
      retryDelay = retryDelay ? Math.min(retryDelay * 2, 5000) : 250;
      setTimeout(listen, retryDelay).unref();
    }
    server.on("error", onError);
    server.once("listening", () => {
      server.off("error", onError);
      if (retryDelay) console.info(`magpie-week-split: 端口 ${port} 已恢复`);
      // 等本轮结束再定时，慢请求不会积压，正常时每分钟启动一轮。
      const tick = async () => {
        const state = await app.run(null, true).catch(() => null);
        if (state?.active) void prices.sync();
        if (server.listening) timer = setTimeout(tick, app.checkDelay());
      };
      let timer = setTimeout(tick, app.checkDelay());
      server.once("close", () => clearTimeout(timer));
      resolve();
    });
    listen();
  });
}

export default {
  id: "magpie-week-split",
  async server(_input, options) {
    starting ??= start(Number(options?.port) || 3597).catch(error => {
      starting = undefined;
      throw error;
    });
    await starting;
    return {};
  },
};
