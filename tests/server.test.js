import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, chatEndpoint } from "../server.js";

test("地址统一接受基础路径和完整路径", () => {
  assert.equal(
    chatEndpoint("https://example.com/v1/"),
    "https://example.com/v1/chat/completions",
  );
  assert.equal(
    chatEndpoint("https://example.com/v1/chat/completions"),
    "https://example.com/v1/chat/completions",
  );
  assert.throws(() => chatEndpoint("file:///etc/passwd"));
  assert.throws(() => chatEndpoint("https://user:pass@example.com"));
});
test("本地代理正确传递参数、隐藏 Key、不允许外站调用", async (t) => {
  let received;
  const server = createServer({
    upstreamFetch: async (url, options) => {
      received = { url, ...options };
      return Response.json({
        choices: [
          { message: { content: '{"ok":true}' }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 10 },
      });
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const input = {
    baseUrl: "https://example.com/v1",
    apiKey: "secret",
    model: "test",
    jsonMode: true,
    messages: [{ role: "user", content: "连接测试" }],
  };
  const options = {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Avalon-Local": "1" },
    body: JSON.stringify(input),
  };
  const response = await fetch(base + "/api/chat", options);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    content: '{"ok":true}',
    usage: { prompt_tokens: 10 },
  });
  assert.equal(received.headers.Authorization, "Bearer secret");
  assert.equal(JSON.parse(received.body).response_format.type, "json_object");
  assert.equal(JSON.parse(received.body).max_tokens, 8192);
  assert.equal(
    (
      await fetch(base + "/api/chat", {
        ...options,
        headers: { ...options.headers, Origin: "https://evil.example" },
      })
    ).status,
    403,
  );
  const page = await fetch(base);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /阿瓦隆/);
  assert.equal(
    (await fetch(base + "/api/chat", { method: "POST" })).status,
    403,
  );
});
test("上游报错回显凭据时会脱敏", async (t) => {
  const server = createServer({
    timeout: 50,
    upstreamFetch: async () =>
      Response.json(
        { error: { message: "invalid secret-key" } },
        { status: 401 },
      ),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(
    `http://127.0.0.1:${server.address().port}/api/chat`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Avalon-Local": "1" },
      body: JSON.stringify({
        baseUrl: "https://example.com/v1",
        apiKey: "secret-key",
        model: "test",
        messages: [{ role: "user", content: "test" }],
      }),
    },
  );
  assert.equal(response.status, 502);
  assert.ok(!(await response.text()).includes("secret-key"));
});
test("超时中止上游连接，服务仍能接收后续请求", async (t) => {
  let calls = 0;
  const server = createServer({
    timeout: 30,
    upstreamFetch: async (_, { signal }) => {
      if (++calls > 1)
        return Response.json({
          choices: [{ message: { content: '{"ok":true}' } }],
        });
      return new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        }),
      );
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const options = {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Avalon-Local": "1" },
    body: JSON.stringify({
      baseUrl: "https://example.com/v1",
      apiKey: "test",
      model: "test",
      messages: [{ role: "user", content: "test" }],
    }),
  };
  const url = `http://127.0.0.1:${server.address().port}/api/chat`;
  const failed = await fetch(url, options);
  assert.equal(failed.status, 502);
  assert.match((await failed.json()).error, /中断或超过/);
  assert.equal((await fetch(url, options)).status, 200);
});
