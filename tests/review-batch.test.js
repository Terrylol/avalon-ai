import test from "node:test";
import assert from "node:assert/strict";
import { runReviewBatch } from "../public/review-batch.js";

const configFor = (actor) => ({
  baseUrl: "https://example.com/v1",
  apiKey: "test",
  model: `model-${actor}`,
});
test("整局复盘串行处理并跳过已完成角色", async () => {
  const calls = [];
  const progress = [];
  let inFlight = 0;
  const result = await runReviewBatch({
    reviewId: "game-1",
    actors: [0, 1, 2, 3, 4],
    completedActors: [0],
    configFor,
    request: async (route, options) => {
      assert.equal(inFlight++, 0);
      await Promise.resolve();
      calls.push(options.body.actor);
      assert.equal(options.body.config.model, `model-${options.body.actor}`);
      assert.equal(route, "reviews/game-1/analyze");
      inFlight--;
    },
    onProgress: (event) => progress.push(event),
  });
  assert.deepEqual(calls, [1, 2, 3, 4]);
  assert.equal(result.skipped, 1);
  assert.deepEqual(result.completed, [1, 2, 3, 4]);
  assert.equal(result.failed.length, 0);
  assert.equal(progress.at(-1).done, 4);
});
test("一个角色失败后继续其他角色，再次执行只请求未完成者", async () => {
  const calls = [];
  const result = await runReviewBatch({
    reviewId: "game-1",
    actors: [0, 1, 2, 3, 4],
    configFor,
    request: async (_, { body }) => {
      calls.push(body.actor);
      if (body.actor === 2) throw new Error("模型超时");
    },
  });
  assert.deepEqual(calls, [0, 1, 2, 3, 4]);
  assert.deepEqual(result.completed, [0, 1, 3, 4]);
  assert.deepEqual(result.failed, [{ actor: 2, error: "模型超时" }]);
  const retries = [];
  await runReviewBatch({
    reviewId: "game-1",
    actors: [0, 1, 2, 3, 4],
    completedActors: result.completed,
    configFor,
    request: async (_, { body }) => retries.push(body.actor),
  });
  assert.deepEqual(retries, [2]);
});
test("先检查所有待复盘座位配置，避免执行到中途才发现缺配置", async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      runReviewBatch({
        reviewId: "game-1",
        actors: [0, 1, 2, 3, 4],
        configFor: (actor) => (actor === 4 ? {} : configFor(actor)),
        request: async () => {
          calls++;
        },
      }),
    /5 号/,
  );
  assert.equal(calls, 0);
});
test("全部已完成时不调用模型，也不要求配置", async () => {
  const result = await runReviewBatch({
    reviewId: "game-1",
    actors: [0, 1, 2, 3, 4],
    completedActors: [0, 1, 2, 3, 4],
    configFor: () => {
      throw new Error("不应读取配置");
    },
    request: () => {
      throw new Error("不应调用模型");
    },
  });
  assert.equal(result.skipped, 5);
  assert.equal(result.completed.length, 0);
});
