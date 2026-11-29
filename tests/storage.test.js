import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import {
  JsonStorage,
  SupabaseStorage,
  createStorage,
} from "../server/storage.js";
import {
  experienceData,
  validateBundle,
  selectExperiences,
} from "../server/knowledge.js";
import { createMemoryApi } from "../server/memory-api.js";
import { createServer } from "../server.js";
import {
  createGame,
  nextActor,
  actionId,
  applyAction,
} from "../public/engine.js";
import { demoResponse, buildMessages } from "../public/prompts.js";

async function localStore(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "avalon-memory-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { store: new JsonStorage(directory), directory };
}
const experience = (pool = "general") =>
  experienceData({
    pool,
    text: "任务成功不能单独证明队员的身份。",
    context: "根据任务结果组队时",
    counterexample: "已经有额外身份信息时需要综合判断。",
  });
function finishedGame() {
  let game = createGame({ mode: "live" });
  while (game.phase !== "ended") {
    const actor = nextActor(game);
    game = applyAction(game, {
      id: actionId(game),
      actor,
      response: demoResponse(game, actor),
      messages: buildMessages(game, actor),
    });
  }
  return game;
}

test("JSON 并发写不丢记录，重启可读，更新使用版本检查", async (t) => {
  const { store, directory } = await localStore(t);
  const second = new JsonStorage(directory);
  await Promise.all(
    Array.from({ length: 25 }, (_, i) =>
      (i % 2 ? store : second).create("experience", `exp-${i}`, experience()),
    ),
  );
  assert.equal(
    (await new JsonStorage(directory).list("experience")).length,
    25,
  );
  const original = await store.get("experience", "exp-0");
  const enabled = await store.update(
    "experience",
    original.id,
    { ...original.data, status: "enabled" },
    1,
  );
  assert.equal(enabled.revision, 2);
  await assert.rejects(
    () => second.update("experience", original.id, original.data, 1),
    (error) => error.status === 409,
  );
  assert.equal(
    (await readdir(directory)).filter((f) => f.endsWith(".tmp")).length,
    0,
  );
});
test("JSON 原文件损坏时拒绝覆盖，之后修复可继续写", async (t) => {
  const { store, directory } = await localStore(t);
  const file = path.join(directory, "experiences.json");
  await writeFile(file, "broken");
  await assert.rejects(
    () => store.create("experience", "e", experience()),
    /无法读取/,
  );
  assert.equal(await readFile(file, "utf8"), "broken");
  await writeFile(file, JSON.stringify({ version: 2, records: [] }));
  await store.create("experience", "e", experience());
  assert.ok(await store.get("experience", "e"));
});
test("导入先校验整批、相同 ID 不覆盖，拒绝非法整批", async (t) => {
  const { store } = await localStore(t);
  const existing = await store.create("experience", "e", experience());
  const incoming = [
    {
      kind: "experience",
      id: "e",
      data: { ...experience(), status: "enabled" },
    },
    { kind: "experience", id: "new", data: experience("merlin") },
  ];
  assert.deepEqual(await store.importRecords(incoming), {
    imported: 1,
    skipped: 1,
  });
  assert.deepEqual(await store.get("experience", "e"), existing);
  assert.throws(
    () =>
      validateBundle({
        format: "avalon-experiences-v2",
        records: [
          incoming[1],
          {
            kind: "experience",
            id: "bad",
            data: { ...experience(), pool: "invalid" },
          },
        ],
      }),
    /分类/,
  );
});

// PostgREST 协议替身，验证适配器发出的过滤、分页、密钥头与 RPC 数据格式。
function remoteMock(key = "sb_secret_test") {
  const rows = new Map();
  const calls = [];
  const request = async (input, options) => {
    assert.equal(options.headers.apikey, key);
    if (key.startsWith("sb_secret_")) assert.ok(!options.headers.Authorization);
    else assert.equal(options.headers.Authorization, `Bearer ${key}`);
    const url = new URL(input);
    calls.push({ url, options });
    const body = options.body ? JSON.parse(options.body) : null;
    const token = (r) => `${r.kind}:${r.id}`;
    if (url.pathname.endsWith("/rpc/avalon_export_experiences"))
      return Response.json(
        [...rows.values()].map((r) => ({
          kind: r.kind,
          id: r.id,
          data: r.data,
          revision: r.revision,
          updatedAt: r.updated_at,
        })),
      );
    const matches = (r) =>
      ["kind", "id", "revision"].every(
        (k) =>
          !url.searchParams.has(k) ||
          String(r[k]) === url.searchParams.get(k).slice(3),
      );
    if (url.pathname.endsWith("/rpc/avalon_import_experiences")) {
      if (body.anchor_id && rows.has(`${body.anchor_kind}:${body.anchor_id}`))
        return Response.json({ imported: 0, skipped: body.incoming.length });
      let imported = 0;
      for (const record of body.incoming)
        if (!rows.has(token(record))) {
          rows.set(token(record), {
            ...record,
            revision: record.revision || 1,
            updated_at: record.updatedAt || new Date().toISOString(),
          });
          imported++;
        }
      return Response.json({
        imported,
        skipped: body.incoming.length - imported,
      });
    }
    if (options.method === "POST") {
      if (rows.has(token(body))) return Response.json([]);
      const row = { ...body, updated_at: new Date().toISOString() };
      rows.set(token(row), row);
      return Response.json([row]);
    }
    const selected = [...rows.values()]
      .filter(matches)
      .sort((a, b) => a.id.localeCompare(b.id));
    if (options.method === "PATCH") {
      const changed = selected.map((r) => ({ ...r, ...body }));
      for (const row of changed) rows.set(token(row), row);
      return Response.json(changed);
    }
    const offset = Number(url.searchParams.get("offset") || 0);
    const limit = Number(url.searchParams.get("limit") || 1000);
    return Response.json(selected.slice(offset, offset + limit));
  };
  return { request, rows, calls };
}
test("Supabase 与 JSON 读写协议一致，新旧服务端密钥均正确传递", async () => {
  for (const key of ["sb_secret_test", "legacy-jwt"]) {
    const mock = remoteMock(key);
    const store = new SupabaseStorage({
      url: "https://test.supabase.co",
      key,
      request: mock.request,
    });
    const record = await store.create("experience", "e", experience());
    assert.equal(record.revision, 1);
    assert.deepEqual(
      await store.create("experience", "e", {
        ...experience(),
        text: "不覆盖",
      }),
      record,
    );
    const changed = await store.update(
      "experience",
      "e",
      { ...record.data, status: "enabled" },
      1,
    );
    assert.equal(changed.revision, 2);
    await assert.rejects(
      () => store.update("experience", "e", record.data, 1),
      (error) => error.status === 409,
    );
    assert.equal(selectExperiences(await store.list("experience")).length, 1);
    assert.deepEqual(
      await store.importRecords([
        { kind: "experience", id: "e", data: experience() },
        { kind: "experience", id: "new", data: experience() },
      ]),
      { imported: 1, skipped: 1 },
    );
    assert.equal((await store.exportRecords()).length, 2);
  }
});
test("Supabase 分页导出不截断，云端失败不回退本地或泄漏凭据", async () => {
  const mock = remoteMock();
  for (let i = 0; i < 1001; i++)
    mock.rows.set(`experience:e-${i}`, {
      kind: "experience",
      id: `e-${i}`,
      data: experience(),
      revision: 1,
      updated_at: new Date().toISOString(),
    });
  const store = new SupabaseStorage({
    url: "https://test.supabase.co",
    key: "sb_secret_test",
    request: mock.request,
  });
  assert.equal((await store.list("experience")).length, 1001);
  assert.equal(mock.calls.length, 3);
  const broken = createStorage(
    {
      MEMORY_STORAGE: "supabase",
      SUPABASE_URL: "https://test.supabase.co",
      SUPABASE_SECRET_KEY: "sb_secret_test",
    },
    async () => {
      throw new Error("sb_secret_test");
    },
  );
  await assert.rejects(
    () => broken.list("experience"),
    (error) =>
      !error.message.includes("sb_secret_test") && error.status === 503,
  );
  assert.throws(() => createStorage({ MEMORY_STORAGE: "supabase" }), /需要/);
  assert.throws(() => createStorage({ MEMORY_STORAGE: "unknown" }), /只能/);
});
test("经验按角色选择，每人身份与通用各至多十条，开局后修改库不影响已有局", () => {
  const records = Array.from({ length: 10 }, (_, i) => ({
    id: `e-${i}`,
    revision: 1,
    pool: i < 4 ? "general" : i < 7 ? "merlin" : "assassin",
    text: `经验${i}`,
    context: "",
    counterexample: "",
  }));
  const state = createGame({ experiences: records });
  for (const player of state.players) {
    assert.ok(player.experiences.length <= 20);
    assert.ok(
      player.experiences.every((e) =>
        ["general", player.role].includes(e.pool),
      ),
    );
  }
  records[0].text = "不应影响当前对局";
  assert.ok(!JSON.stringify(state).includes("不应影响当前对局"));
  const merlin = state.players.find((p) => p.role === "merlin");
  assert.match(
    buildMessages(state, merlin.id)[0].content,
    /开局选定的跨局经验/,
  );
  assert.ok(!buildMessages(state, merlin.id)[0].content.includes("经验9"));
});
test("本机完整档案与正式经验分开，复盘结果不落盘", async (t) => {
  const { store, directory } = await localStore(t);
  const archives = new JsonStorage(directory, "matches.json");
  let calls = 0;
  const api = createMemoryApi(
    store,
    async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 10));
      return {
        content: JSON.stringify({
          summary: "应综合证据判断。",
          experiences: [experience()],
        }),
      };
    },
    archives,
  );
  const game = finishedGame();
  game.logs = [
    {
      id: "log",
      actor: 0,
      messages: [{ role: "user", content: "任务" }],
      response: "回答",
      status: "ok",
    },
  ];
  await api("/api/memory/reviews", "POST", {
    game: { ...game, config: { apiKey: "not-stored" } },
  });
  const before = await readFile(archives.file, "utf8");
  assert.ok(!before.includes("not-stored"));
  assert.ok(before.includes("回答"));
  const route = `/api/memory/reviews/${game.id}/analyze`;
  const [result] = await Promise.all([
    api(route, "POST", { actor: 0 }),
    api(route, "POST", { actor: 0 }),
  ]);
  assert.equal(calls, 1);
  assert.equal(result.experiences.length, 1);
  assert.equal((await store.list("experience")).length, 0);
  assert.equal(await readFile(archives.file, "utf8"), before);
  await api(route, "POST", { actor: 0 });
  assert.equal(calls, 2);
  const saved = await api("/api/memory/experiences", "POST", {
    id: "approved",
    ...result.experiences[0],
    evidence: "discard",
    status: "candidate",
  });
  assert.deepEqual(Object.keys(saved.data).sort(), ["pool", "text"]);
  assert.equal(
    (await api("/api/memory/snapshot", "GET")).experiences.length,
    1,
  );
  const frozen = createGame({
    experiences: (await api("/api/memory/snapshot", "GET")).experiences,
  });
  const edited = await api("/api/memory/experiences/approved", "PATCH", {
    revision: 1,
    pool: "general",
    text: "更新经验内容。",
  });
  assert.equal(edited.revision, 2);
  assert.ok(!JSON.stringify(frozen).includes("更新经验内容"));
  const bundle = await api("/api/memory/export", "GET");
  assert.equal(bundle.records.length, 1);
  assert.ok(!JSON.stringify(bundle).includes("revealedRoles"));
  assert.ok(!JSON.stringify(bundle).includes("回答"));
  await api("/api/memory/experiences/approved", "DELETE", { revision: 2 });
  assert.equal((await store.list("experience")).length, 0);
  const archiveRecords = await archives.list("review");
  await assert.rejects(
    () =>
      api("/api/memory/import", "POST", {
        format: "avalon-experiences-v2",
        records: archiveRecords,
      }),
    /只能导入/,
  );
});
test("带人名、座位号的经验被拒绝，演示对局不能生成经验", async (t) => {
  assert.throws(
    () => experienceData({ pool: "general", text: "相信1号。" }),
    /人名或具体座位/,
  );
  const { store } = await localStore(t);
  let calls = 0;
  const api = createMemoryApi(
    store,
    async () => {
      calls++;
    },
    new JsonStorage(path.dirname(store.file), "matches.json"),
  );
  const game = finishedGame();
  game.mode = "demo";
  await api("/api/memory/reviews", "POST", { game });
  await assert.rejects(
    () => api(`/api/memory/reviews/${game.id}/analyze`, "POST", { actor: 0 }),
    /演示/,
  );
  assert.equal(calls, 0);
});
test("HTTP 存储接口限制来源、校验整批导入、保留旧数据", async (t) => {
  const { store } = await localStore(t);
  const server = createServer({ storage: store });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/memory/`;
  const headers = { "Content-Type": "application/json", "X-Avalon-Local": "1" };
  assert.equal((await fetch(base + "export")).status, 403);
  assert.equal((await fetch(base + "status", { headers })).status, 200);
  const created = await (
    await fetch(base + "experiences", {
      method: "POST",
      headers,
      body: JSON.stringify(experience()),
    })
  ).json();
  assert.deepEqual(Object.keys(created.data).sort(), ["pool", "text"]);
  const bundle = {
    format: "avalon-experiences-v2",
    records: [
      { kind: "experience", id: "okay", data: experience() },
      { kind: "experience", id: "invalid", data: { pool: "missing" } },
    ],
  };
  assert.equal(
    (
      await fetch(base + "import", {
        method: "POST",
        headers,
        body: JSON.stringify(bundle),
      })
    ).status,
    400,
  );
  assert.equal((await store.list("experience")).length, 1);
});

test("旧数据先备份，仅迁移启用经验，重启不复活已删经验", async (t) => {
  const { directory } = await localStore(t);
  const { createMemoryServices } = await import("../server/migration.js");
  const { archiveGame } = await import("../server/knowledge.js");
  const legacy = {
    version: 1,
    records: [
      { kind: "review", id: "placeholder", data: {} },
      ...["enabled", "candidate", "disabled"].map((status, i) => ({
        kind: "experience",
        id: `old-${i}`,
        revision: 3,
        updatedAt: new Date().toISOString(),
        data: { ...experience(), status, evidence: "旧依据" },
      })),
      { kind: "analysis", id: "old-analysis", data: { summary: "旧复盘" } },
    ],
  };
  const g = finishedGame();
  legacy.records[0] = {
    kind: "review",
    id: g.id,
    data: archiveGame(g),
    revision: 1,
  };
  await writeFile(
    path.join(directory, "knowledge.json"),
    JSON.stringify(legacy),
  );
  const env = { MEMORY_DATA_DIR: directory };
  const services = createMemoryServices(env);
  await services.initialize();
  assert.equal((await services.archives.list("review")).length, 1);
  assert.equal((await services.store.list("experience")).length, 1);
  assert.deepEqual(
    (await services.store.get("experience", "old-0")).data,
    experience(),
  );
  const backups = await readdir(path.join(directory, "backups"));
  assert.equal(backups.length, 1);
  assert.equal(
    JSON.parse(
      await readFile(path.join(directory, "backups", backups[0]), "utf8"),
    ).records.length,
    5,
  );
  await services.store.delete("experience", "old-0", 3);
  await createMemoryServices(env).initialize();
  assert.equal((await services.store.list("experience")).length, 0);
});

test("Supabase 断连也能独立归档和读取本机单局", async (t) => {
  const { directory } = await localStore(t);
  const { createMemoryServices } = await import("../server/migration.js");
  let requests = 0;
  const services = createMemoryServices(
    {
      MEMORY_DATA_DIR: directory,
      MEMORY_STORAGE: "supabase",
      SUPABASE_URL: "https://test.supabase.co",
      SUPABASE_SECRET_KEY: "sb_secret_test",
    },
    async () => {
      requests++;
      throw new Error("offline");
    },
  );
  const api = createMemoryApi(
    services.store,
    async () => {},
    services.archives,
    services.initialize,
    services.initializeArchives,
  );
  const game = finishedGame();
  await api("/api/memory/reviews", "POST", { game });
  assert.equal((await api("/api/memory/reviews", "GET")).records.length, 1);
  assert.equal(requests, 0);
  await assert.rejects(() => api("/api/memory/experiences", "GET"), /无法连接/);
  assert.equal((await services.archives.list("review")).length, 1);
});
