import http from "node:http";
import { completeChat } from "./server/model.js";
import { createMemoryServices } from "./server/migration.js";
import { JsonStorage } from "./server/storage.js";
import { createMemoryApi } from "./server/memory-api.js";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(fileURLToPath(new URL("./public/", import.meta.url)));
const types = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
};
export { chatEndpoint } from "./server/model.js";

function json(res, status, data) {
  if (res.destroyed) return;
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}
async function readJson(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 8 * 1024 * 1024)
      throw new Error("请求超过 8 MB，请减少对局历史长度。");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
export function createServer({
  upstreamFetch = fetch,
  timeout = 180_000,
  storage,
  archives,
} = {}) {
  const services = storage
    ? {
        store: storage,
        archives:
          archives ||
          new JsonStorage(
            storage.file
              ? path.dirname(storage.file)
              : process.env.MEMORY_DATA_DIR || "./data",
            "matches.json",
          ),
      }
    : createMemoryServices();
  const memoryApi = createMemoryApi(
    services.store,
    (input) => completeChat(input, { request: upstreamFetch }),
    services.archives,
    services.initialize,
    services.initializeArchives,
  );
  return http.createServer(async (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    const host = req.headers.host || "";
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host))
      return json(res, 403, { error: "此服务仅供本机访问。" });
    let pathname;
    try {
      pathname = decodeURIComponent(
        new URL(req.url, `http://${host}`).pathname,
      );
    } catch {
      return json(res, 400, { error: "无效地址。" });
    }
    if (pathname.startsWith("/api/memory/")) {
      if (
        req.headers["x-avalon-local"] !== "1" ||
        (req.headers.origin && req.headers.origin !== `http://${host}`)
      )
        return json(res, 403, { error: "只接受本机页面的请求。" });
      try {
        let body = {};
        if (["POST", "PATCH", "DELETE"].includes(req.method)) {
          try {
            body = await readJson(req);
          } catch {
            return json(res, 400, {
              error: "请求体不是有效 JSON，或超过 8 MB。",
            });
          }
        }
        const result = await memoryApi(pathname, req.method, body);
        return json(res, 200, result);
      } catch (error) {
        const message = error.status
          ? error.message
          : "经验库操作失败，请检查存储配置或模型响应后重试。";
        return json(res, error.status || 502, { error: message });
      }
    }
    if (pathname === "/api/chat") {
      if (req.method !== "POST")
        return json(res, 405, { error: "请使用 POST。" });
      if (
        req.headers["x-avalon-local"] !== "1" ||
        (req.headers.origin && req.headers.origin !== `http://${host}`)
      )
        return json(res, 403, { error: "只接受本机页面的请求。" });
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), timeout);
      res.on("close", () => abort.abort());
      let apiKey = "";
      try {
        const input = await readJson(req);
        apiKey = input.apiKey;
        json(
          res,
          200,
          await completeChat(input, {
            request: upstreamFetch,
            signal: abort.signal,
          }),
        );
      } catch (error) {
        let message = abort.signal.aborted
          ? "请求已中断或超过 180 秒，请重试或调整模型配置。"
          : error.message;
        if (apiKey) message = message.replaceAll(apiKey, "[已隐藏 Key]");
        json(res, 502, { error: message.slice(0, 1500) });
      } finally {
        clearTimeout(timer);
      }
      return;
    }
    if (!["GET", "HEAD"].includes(req.method))
      return json(res, 405, { error: "不支持此方法。" });
    const file = path.resolve(
      root,
      `.${pathname === "/" ? "/index.html" : pathname}`,
    );
    if (!file.startsWith(root + path.sep))
      return json(res, 403, { error: "禁止访问。" });
    try {
      const content = await readFile(file);
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'",
      );
      res.writeHead(200, {
        "Content-Type": types[path.extname(file)] || "application/octet-stream",
        "Cache-Control": "no-cache",
      });
      res.end(req.method === "HEAD" ? undefined : content);
    } catch {
      json(res, 404, { error: "文件不存在。" });
    }
  });
}
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    process.loadEnvFile(".env");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const port = Number(process.env.PORT || 3210);
  createServer().listen(port, "127.0.0.1", () =>
    console.log(`阿瓦隆 AI 圆桌已启动：http://127.0.0.1:${port}`),
  );
}
