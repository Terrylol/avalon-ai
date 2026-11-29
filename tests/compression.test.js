import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { JsonStorage, SupabaseStorage } from "../server/storage.js";
import { createMemoryApi } from "../server/memory-api.js";
import { createCompressor } from "../server/compression.js";
import { createGame } from "../public/engine.js";
import { buildMessages } from "../public/prompts.js";
import { selectExperiences } from "../server/knowledge.js";
const config = {
  baseUrl: "https://test.invalid/v1",
  apiKey: "secret-for-test",
  model: "global-model",
  jsonMode: true,
};
const entries = (pool, n, prefix = "e") =>
  Array.from({ length: n }, (_, i) => ({
    kind: "experience",
    id: `${prefix}-${i}`,
    data: { pool, text: `经验内容${i}` },
  }));
const output = (pool = "general") => ({
  content: JSON.stringify({ experiences: entries(pool, 5).map((r) => r.data) }),
});
async function setup(t) {
  const dir = await mkdtemp(tmpdir() + "/avalon-compression-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, store: new JsonStorage(dir) };
}

test("10条不调用，第11条保存后自动压到5条；其它池和已有游戏不变", async (t) => {
  const { store, dir } = await setup(t);
  await store.importRecords([
    ...entries("general", 10),
    ...entries("merlin", 2, "m"),
  ]);
  const frozen = createGame({
    experiences: selectExperiences(await store.list("experience")),
  });
  const before = JSON.stringify(frozen);
  let calls = 0;
  const api = createMemoryApi(store, async (input) => {
    calls++;
    assert.equal(input.model, "global-model");
    assert.equal(JSON.parse(input.messages[1].content).length, 11);
    return output();
  });
  const result = await api("/api/memory/experiences", "POST", {
    id: "new",
    pool: "general",
    text: "新的经验",
    compressionConfig: config,
  });
  assert.equal(calls, 1);
  assert.equal(result.compression[0].status, "compressed");
  const records = await store.list("experience");
  assert.equal(records.filter((r) => r.data.pool === "general").length, 5);
  assert.equal(records.filter((r) => r.data.pool === "merlin").length, 2);
  assert.equal(JSON.stringify(frozen), before);
  assert.deepEqual(await readdir(dir), ["experiences.json"]);
  assert.ok(!(await readFile(store.file, "utf8")).includes(config.apiKey));
});

test("一次批量新增后每个受影响池只压缩一次，13条固定压到5条", async (t) => {
  const { store } = await setup(t);
  await store.importRecords([
    ...entries("general", 10),
    ...entries("assassin", 10, "a"),
  ]);
  let calls = 0;
  const api = createMemoryApi(store, async (input) => {
    calls++;
    const data = JSON.parse(input.messages[1].content);
    assert.equal(data.length, 13);
    return output(data[0].pool);
  });
  const result = await api("/api/memory/experiences/batch", "POST", {
    experiences: [
      ...entries("general", 3, "ng"),
      ...entries("assassin", 3, "na"),
    ].map((r) => ({ id: r.id, ...r.data })),
    compressionConfig: config,
  });
  assert.equal(result.imported, 6);
  assert.equal(calls, 2);
  assert.equal((await store.list("experience")).length, 10);
});

test("导入超限触发压缩，缺全局配置时新增仍保存，手动重试成功", async (t) => {
  const { store } = await setup(t);
  let calls = 0;
  const api = createMemoryApi(store, async () => {
    calls++;
    return output();
  });
  const imported = await api("/api/memory/import", "POST", {
    format: "avalon-experiences-v2",
    records: entries("general", 13),
  });
  assert.equal(imported.imported, 13);
  assert.equal(imported.compression[0].status, "failed");
  assert.equal(calls, 0);
  assert.equal((await store.list("experience")).length, 13);
  const retried = await api("/api/memory/compress", "POST", {
    compressionConfig: config,
  });
  assert.equal(calls, 1);
  assert.equal(retried.compression.find((r) => r.pool === "general").count, 5);
  await api("/api/memory/compress", "POST", { compressionConfig: config });
  assert.equal(calls, 1);
});

test("无效JSON、条数错误、超长、重复、跨身份和接口报错都不改原池", async (t) => {
  const { store } = await setup(t);
  await store.importRecords(entries("general", 11));
  const before = await readFile(store.file, "utf8");
  const bad = [
    { content: "{" },
    { content: JSON.stringify({ experiences: [] }) },
    {
      content: JSON.stringify({
        experiences: [
          { pool: "general", text: "长".repeat(801) },
          ...entries("general", 4).map((r) => r.data),
        ],
      }),
    },
    {
      content: JSON.stringify({
        experiences: Array(5).fill({ pool: "general", text: "重复" }),
      }),
    },
    output("merlin"),
    new Error(config.apiKey),
  ];
  for (const value of bad) {
    const compress = createCompressor(store, async () => {
      if (value instanceof Error) throw value;
      return value;
    });
    const result = await compress(["general"], config);
    assert.equal(result[0].status, "failed");
    assert.ok(!result[0].error.includes(config.apiKey));
    assert.equal(await readFile(store.file, "utf8"), before);
  }
});

test("压缩期间另一个实例新增、编辑、删除都拒绝替换，不丢并发修改", async (t) => {
  for (const action of ["create", "update", "delete"]) {
    const { store, dir } = await setup(t);
    await store.importRecords(entries("general", 11));
    const second = new JsonStorage(dir);
    const compress = createCompressor(store, async () => {
      if (action === "create")
        await second.create("experience", "concurrent", {
          pool: "general",
          text: "并发新增",
        });
      if (action === "update")
        await second.update(
          "experience",
          "e-0",
          { pool: "general", text: "并发编辑" },
          1,
        );
      if (action === "delete") await second.delete("experience", "e-0", 1);
      return output();
    });
    const result = await compress(["general"], config);
    assert.equal(result[0].status, "failed");
    assert.match(result[0].error, /发生变化/);
    const records = await store.list("experience");
    assert.equal(
      records.length,
      action === "create" ? 12 : action === "delete" ? 10 : 11,
    );
    if (action === "update")
      assert.equal(
        (await store.get("experience", "e-0")).data.text,
        "并发编辑",
      );
  }
});

test("新局各取最新10条角色与通用经验，每轮请求都包含且不混入其它身份", () => {
  const records = [
    ...entries("general", 12, "g"),
    ...entries("merlin", 12, "m"),
    ...entries("assassin", 12, "a"),
  ].map((r, i) => ({
    ...r,
    revision: 1,
    updatedAt: new Date(i * 1000).toISOString(),
    data: { ...r.data, text: r.id },
  }));
  const game = createGame({ experiences: selectExperiences(records) });
  const p = game.players.find((p) => p.role === "merlin");
  assert.equal(p.experiences.length, 20);
  assert.equal(p.experiences.filter((e) => e.pool === "general").length, 10);
  assert.ok(
    !p.experiences.some((e) => ["g-0", "g-1", "m-0", "m-1"].includes(e.id)),
  );
  const prompt = buildMessages(game, p.id)[0].content;
  assert.ok(prompt.includes("m-11"));
  assert.ok(prompt.includes("g-11"));
  assert.ok(!prompt.includes("a-11"));
});

test("Supabase压缩使用单一事务RPC，冲突转换为409", async () => {
  let called = 0;
  const store = new SupabaseStorage({
    url: "https://test.supabase.co",
    key: "sb_secret_test",
    request: async (url, options) => {
      called++;
      assert.ok(url.endsWith("/rpc/avalon_replace_experience_pool"));
      const body = JSON.parse(options.body);
      assert.equal(body.target_pool, "general");
      assert.equal(body.expected.length, 11);
      assert.equal(body.replacements.length, 5);
      assert.equal(body.replacements[0].data.pool, "general");
      return Response.json({ replaced: called === 1, count: 5 });
    },
  });
  assert.equal(
    (
      await store.replacePool(
        "general",
        entries("general", 11).map((r) => ({ ...r, revision: 1 })),
        entries("general", 5).map((r) => r.data),
      )
    ).count,
    5,
  );
  await assert.rejects(
    () =>
      store.replacePool(
        "general",
        entries("general", 11).map((r) => ({ ...r, revision: 1 })),
        entries("general", 5).map((r) => r.data),
      ),
    (error) => error.status === 409,
  );
});
