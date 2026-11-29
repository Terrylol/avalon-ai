import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { GameController, defaultConfig } from "../public/controller.js";
import {
  AutomationRunner,
  AUTOMATION_KEY,
  retryDelay,
} from "../public/automation.js";
import { demoResponse } from "../public/prompts.js";
import { nextActor } from "../public/engine.js";
import { JsonStorage } from "../server/storage.js";
import { createMemoryApi } from "../server/memory-api.js";
import { calculateStatistics } from "../server/statistics.js";
const config = {
  ...defaultConfig(),
  baseUrl: "https://test.invalid/v1",
  apiKey: "not-persisted",
  model: "test-model",
};
function browserStorage() {
  const map = new Map();
  return {
    getItem: (k) => map.get(k) || null,
    setItem: (k, v) => map.set(k, v),
    removeItem: (k) => map.delete(k),
  };
}
async function setup(t) {
  const dir = await mkdtemp(tmpdir() + "/avalon-auto-test-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new JsonStorage(dir),
    archives = new JsonStorage(dir, "matches.json");
  let modelCalls = 0;
  const complete = async () => {
    modelCalls++;
    return {
      content: JSON.stringify({
        summary: "本角色应综合证据判断。",
        experiences: [
          { pool: "general", text: "任务结果需要结合公开投票综合判断。" },
        ],
      }),
    };
  };
  const api = createMemoryApi(store, complete, archives);
  const storage = browserStorage();
  let c;
  c = new GameController({
    storage,
    request: async () => ({
      content: JSON.stringify(demoResponse(c.game, nextActor(c.game))),
    }),
  });
  c.config = structuredClone(config);
  c.delay = 0;
  const request = (route, options = {}) =>
    api("/api/memory/" + route, options.method || "GET", options.body);
  return {
    dir,
    store,
    archives,
    api,
    request,
    storage,
    c,
    calls: () => modelCalls,
  };
}

test("全自动跑两局，逐角色复盘保存、统计、新局经验、目标结束均串联", async (t) => {
  const x = await setup(t);
  const runner = new AutomationRunner(x.c, {
    request: x.request,
    storage: x.storage,
    wait: async () => {},
  });
  await runner.start(2);
  assert.equal(runner.session.completed, 2);
  assert.equal(runner.running, false);
  assert.equal(x.calls(), 10);
  const records = await x.archives.list("review");
  assert.equal(records.length, 2);
  assert.ok(records.every((r) => r.data.automation.finished));
  assert.ok(
    records.every((r) =>
      Object.values(r.data.automation.actors).every((a) => a.saved),
    ),
  );
  assert.ok(x.c.game.players.every((p) => p.experiences.length === 5));
  assert.equal((await x.store.list("experience")).length, 10);
  assert.ok(!JSON.stringify(runner.session).includes(config.apiKey));
  assert.ok(!(await readFile(x.archives.file, "utf8")).includes(config.apiKey));
  const stats = await x.request("statistics");
  assert.equal(stats.games, 2);
  assert.ok(stats.seats.every((p) => p.games === 2));
  assert.ok(
    Object.entries(stats.roles).every(
      ([role, r]) => r.games === (role === "minion" ? 0 : 2),
    ),
  );
});

test("自动行动超出普通两次限制持续重试，配置更新生效，重试间隔封顶60秒", async (t) => {
  const x = await setup(t);
  let attempts = 0;
  const original = x.c.request;
  const delays = [];
  x.c.request = async (config) => {
    attempts++;
    if (attempts <= 4) throw new Error("temporary");
    assert.equal(config.model, "updated-model");
    return original();
  };
  const runner = new AutomationRunner(x.c, {
    request: x.request,
    storage: x.storage,
    wait: async (ms) => {
      delays.push(ms);
      if (ms > 0) x.c.config.model = "updated-model";
    },
  });
  await runner.start(1);
  assert.equal(runner.session.completed, 1);
  assert.ok(delays.includes(2000));
  assert.ok(delays.includes(16000));
  assert.equal(retryDelay(10000), 60000);
});

test("停止不丢当前响应，恢复接着当前局并计入目标；新实例不会自动运行", async (t) => {
  const x = await setup(t);
  let runner;
  const original = x.c.request;
  let first = true;
  x.c.request = async () => {
    if (first) {
      first = false;
      runner.stop();
    }
    return original();
  };
  runner = new AutomationRunner(x.c, {
    request: x.request,
    storage: x.storage,
    wait: async () => {},
  });
  await runner.start(1);
  assert.equal(x.c.game.revision, 1);
  assert.equal(runner.session.completed, 0);
  const id = x.c.game.id;
  const restored = new AutomationRunner(x.c, {
    request: x.request,
    storage: x.storage,
    wait: async () => {},
  });
  assert.equal(restored.running, false);
  assert.equal(restored.resumable, true);
  await restored.start(1, { resume: true });
  assert.equal(restored.session.completed, 1);
  assert.equal(x.c.game.id, id);
});

test("复盘响应丢失后恢复不会重复调用；保存和完成接口重复请求不重插经验", async (t) => {
  const x = await setup(t);
  let runner;
  let lost = false;
  const request = async (route, options) => {
    const result = await x.request(route, options);
    if (!lost && route.endsWith("/auto-review")) {
      lost = true;
      runner.stop();
      throw new Error("response lost");
    }
    return result;
  };
  runner = new AutomationRunner(x.c, {
    request,
    storage: x.storage,
    wait: async () => {},
  });
  await runner.start(1);
  assert.equal(x.calls(), 1);
  const id = x.c.game.id;
  const restored = new AutomationRunner(x.c, {
    request: x.request,
    storage: x.storage,
    wait: async () => {},
  });
  await restored.start(1, { resume: true });
  assert.equal(x.calls(), 5);
  const before = await readFile(x.store.file, "utf8");
  for (let actor = 0; actor < 5; actor++)
    await x.request(`reviews/${id}/auto-save`, {
      method: "POST",
      body: { actor },
    });
  await x.request(`reviews/${id}/auto-finish`, {
    method: "POST",
    body: { compressionConfig: config },
  });
  assert.equal(await readFile(x.store.file, "utf8"), before);
});

test("保存或归档失败持续重试；压缩失败仅提示，不阻塞下一局", async (t) => {
  const x = await setup(t);
  let archiveFailed = false,
    saveFailed = false;
  const request = async (route, options) => {
    if (route === "reviews" && !archiveFailed) {
      archiveFailed = true;
      throw new Error("archive failure");
    }
    if (route.endsWith("/auto-save") && !saveFailed) {
      saveFailed = true;
      throw new Error("save failure");
    }
    return x.request(route, options);
  };
  // 已超限池迫使结算时压缩，当前复盘替身返回的不是5条压缩格式，会校验失败。
  await x.store.importRecords(
    Array.from({ length: 11 }, (_, i) => ({
      kind: "experience",
      id: `seed-${i}`,
      data: { pool: "general", text: `经验${i}` },
    })),
  );
  const runner = new AutomationRunner(x.c, {
    request,
    storage: x.storage,
    wait: async () => {},
  });
  await runner.start(2);
  assert.equal(runner.session.completed, 2);
  assert.ok(runner.warning);
  assert.equal((await x.store.list("experience")).length, 21);
});

test("无限运行可停止；已结束的旧局不会自动重复复盘", async (t) => {
  const x = await setup(t);
  let runner;
  runner = new AutomationRunner(x.c, {
    request: x.request,
    storage: x.storage,
    wait: async () => {
      if (runner.session.completed === 2) runner.stop();
    },
  });
  await runner.start(0);
  assert.equal(runner.session.completed, 2);
  const old = x.c.game.id;
  const next = new AutomationRunner(x.c, {
    request: x.request,
    storage: x.storage,
    wait: async () => {},
  });
  await next.start(1);
  assert.notEqual(x.c.game.id, old);
  assert.equal((await x.archives.list("review")).length, 3);
});

test("统计按最终结局计算，重复档案去重，演示不计，人物按身份细分，空样本无伪胜率", () => {
  const players = ["merlin", "percival", "loyal", "morgana", "assassin"].map(
    (role, id) => ({ id, name: `人物${id}`, role }),
  );
  const g = {
    kind: "review",
    id: "a",
    data: {
      gameId: "a",
      mode: "live",
      players,
      winner: "evil",
      quests: [{ success: true }, { success: true }, { success: true }],
      events: [{ kind: "assassination" }],
    },
  };
  const b = {
    kind: "review",
    id: "b",
    data: {
      ...g.data,
      gameId: "b",
      winner: "good",
      players: [...players.slice(1), players[0]].map((p, id) => ({ ...p, id })),
      state: { target: 2 },
    },
  };
  const stats = calculateStatistics([
    g,
    g,
    b,
    { ...g, data: { ...g.data, gameId: "demo", mode: "demo" } },
  ]);
  assert.equal(stats.games, 2);
  assert.equal(stats.roles.merlin.wins, 1);
  assert.equal(stats.roles.assassin.wins, 1);
  assert.equal(stats.seats[0].games, 2);
  assert.equal(stats.seats[0].roles.merlin.losses, 1);
  assert.equal(stats.seats[0].roles.percival.wins, 1);
  assert.equal(stats.assassinations.hits, 1);
  assert.equal(stats.assassinations.total, 2);
  assert.equal(stats.quests.rate, 1);
  assert.equal(calculateStatistics([]).roles.merlin.winRate, null);
});

test("6/7人全自动连续两局，全员复盘保存并沿用批次人数；筛选统计不混入5人", async (t) => {
  for (const playerCount of [6, 7]) {
    const x = await setup(t);
    const runner = new AutomationRunner(x.c, {
      request: x.request,
      storage: x.storage,
      wait: async () => {},
    });
    await runner.start(2, { playerCount });
    assert.equal(runner.session.completed, 2);
    assert.equal(x.calls(), playerCount * 2 + 1);
    // 第2局通用经验超限会额外调用一次压缩替身；格式不符合5条时保留经验并继续。
    const records = await x.archives.list("review");
    assert.ok(records.every((r) => r.data.players.length === playerCount));
    assert.ok(
      records.every(
        (r) => Object.keys(r.data.automation.actors).length === playerCount,
      ),
    );
    assert.ok(records.every((r) => r.data.automation.finished));
    const stats = await x.request(`statistics/${playerCount}`);
    assert.equal(stats.games, 2);
    assert.equal(stats.roles.loyal.games, 4);
    assert.equal((await x.request("statistics/5")).games, 0);
    const id = records[0].id;
    await x.request(`reviews/${id}/analyze`, {
      method: "POST",
      body: { actor: playerCount - 1, config },
    });
    await assert.rejects(
      () =>
        x.request(`reviews/${id}/auto-review`, {
          method: "POST",
          body: { actor: playerCount, config },
        }),
      /座位/,
    );
  }
});
