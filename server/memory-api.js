import { calculateStatistics } from "./statistics.js";
import { createCompressor } from "./compression.js";
import { randomUUID } from "node:crypto";
import { StorageError } from "./storage.js";
import {
  experienceData,
  archiveGame,
  validateBundle,
  selectExperiences,
  checkId,
  buildReviewMessages,
} from "./knowledge.js";
import { parseResponse } from "../public/engine.js";

export function createMemoryApi(
  store,
  complete,
  archives,
  initialize = async () => {},
  initializeArchives = async () => {},
) {
  async function analyzeRecord(record, actor, config) {
    const output = parseResponse(
      (
        await complete({
          ...config,
          messages: buildReviewMessages(record.data, actor),
        })
      ).content,
    );
    if (
      typeof output.summary !== "string" ||
      !output.summary.trim() ||
      output.summary.length > 6000 ||
      !Array.isArray(output.experiences) ||
      output.experiences.length > 3
    )
      throw new StorageError("复盘输出格式无效，请重试。", 502);
    const role = record.data.players[actor].role;
    const experiences = output.experiences.map((e) => {
      if (!["general", role].includes(e.pool))
        throw new StorageError("经验只能归入通用或当前角色。", 502);
      return experienceData(e);
    });
    return {
      actor: actor,
      role,
      summary: output.summary.trim(),
      experiences,
    };
  }
  const pending = new Map();
  const compress = createCompressor(store, complete);
  return async function (pathname, method, body = {}) {
    await (pathname.startsWith("/api/memory/reviews") ||
    pathname.startsWith("/api/memory/statistics")
      ? initializeArchives()
      : initialize());
    const statsRoute = pathname.match(
      /^\/api\/memory\/statistics(?:\/(5|6|7))?$/,
    );
    if (statsRoute && method === "GET")
      return calculateStatistics(
        await archives.list("review"),
        statsRoute[1] ? Number(statsRoute[1]) : null,
      );
    const autoRoute = pathname.match(
      /^\/api\/memory\/reviews\/([a-zA-Z0-9:_-]+)\/(auto-review|auto-save|auto-finish)$/,
    );
    if (autoRoute && method === "POST") {
      const id = checkId(autoRoute[1]),
        action = autoRoute[2];
      if (
        action !== "auto-finish" &&
        (!Number.isInteger(body.actor) || body.actor < 0 || body.actor > 6)
      )
        throw new StorageError("复盘座位无效。", 400);
      // 同一局的自动复盘与保存串行；持久进度用于响应丢失后的幂等恢复。
      const lock = `auto:${id}`,
        previous = pending.get(lock) || Promise.resolve();
      const operation = previous
        .catch(() => {})
        .then(async () => {
          let record = await archives.get("review", id);
          if (!record || record.data.mode !== "live")
            throw new StorageError("请选择已归档的真实对局。", 400);
          if (
            action !== "auto-finish" &&
            body.actor >= record.data.players.length
          )
            throw new StorageError("复盘座位无效。", 400);
          const progress = structuredClone(
            record.data.automation || { actors: {}, finished: false },
          );
          const persist = async () => {
            record = await archives.update(
              "review",
              id,
              { ...record.data, automation: progress },
              record.revision,
            );
          };
          if (action === "auto-review") {
            if (!progress.actors[body.actor]) {
              const analysis = await analyzeRecord(
                record,
                body.actor,
                body.config,
              );
              progress.actors[body.actor] = { analysis, saved: false };
              await persist();
            }
            return progress.actors[body.actor];
          }
          if (action === "auto-save") {
            const item = progress.actors[body.actor];
            if (!item) throw new StorageError("请先生成此角色复盘。", 400);
            if (!item.saved) {
              await initialize();
              await store.importRecords(
                item.analysis.experiences.map((data, i) => ({
                  kind: "experience",
                  id: `auto:${id}:${body.actor}:${i}`,
                  data,
                })),
              );
              item.saved = true;
              await persist();
            }
            return { saved: true };
          }
          if (progress.finished) return progress;
          if (
            Array.from(
              { length: record.data.players.length },
              (_, i) => i,
            ).some((i) => !progress.actors[i]?.saved)
          )
            throw new StorageError("所有座位的经验尚未保存完成。", 400);
          // 先持久化保存标记，再压缩，重试不会重新插入被压缩掉的经验。
          progress.compression = await compress(
            Object.values(progress.actors).flatMap((a) =>
              a.analysis.experiences.map((e) => e.pool),
            ),
            body.compressionConfig,
          );
          progress.finished = true;
          await persist();
          return progress;
        });
      pending.set(lock, operation);
      try {
        return await operation;
      } finally {
        if (pending.get(lock) === operation) pending.delete(lock);
      }
    }
    if (pathname === "/api/memory/status" && method === "GET")
      return {
        provider: store.provider,
        experiences: (await store.list("experience")).length,
      };
    if (pathname === "/api/memory/snapshot" && method === "GET")
      return { experiences: selectExperiences(await store.list("experience")) };
    if (pathname === "/api/memory/experiences" && method === "GET")
      return { records: await store.list("experience") };
    if (pathname === "/api/memory/compress" && method === "POST") {
      const { POOLS } = await import("./knowledge.js");
      return { compression: await compress(POOLS, body.compressionConfig) };
    }
    if (pathname === "/api/memory/experiences/batch" && method === "POST") {
      if (!Array.isArray(body.experiences) || body.experiences.length > 100)
        throw new StorageError("经验批次无效。", 400);
      const records = body.experiences.map((e) => ({
        kind: "experience",
        id: e.id ? checkId(e.id) : randomUUID(),
        data: experienceData(e),
      }));
      const result = await store.importRecords(records);
      return {
        ...result,
        compression: await compress(
          records.map((r) => r.data.pool),
          body.compressionConfig,
        ),
      };
    }
    if (pathname === "/api/memory/experiences" && method === "POST") {
      const record = await store.create(
        "experience",
        body.id ? checkId(body.id) : randomUUID(),
        experienceData(body),
      );
      return {
        ...record,
        compression: await compress([record.data.pool], body.compressionConfig),
      };
    }
    const exp = pathname.match(
      /^\/api\/memory\/experiences\/([a-zA-Z0-9:_-]+)$/,
    );
    if (exp && ["PATCH", "DELETE"].includes(method)) {
      if (!Number.isSafeInteger(body.revision) || body.revision < 1)
        throw new StorageError("版本无效。", 400);
      const id = checkId(exp[1]);
      if (method === "DELETE")
        return store.delete("experience", id, body.revision);
      const before = await store.get("experience", id);
      const record = await store.update(
        "experience",
        id,
        experienceData(body),
        body.revision,
      );
      return {
        ...record,
        compression:
          before?.data.pool !== record.data.pool
            ? await compress([record.data.pool], body.compressionConfig)
            : [],
      };
    }
    if (pathname === "/api/memory/reviews" && method === "GET")
      return {
        records: (await archives.list("review")).map((r) => ({
          id: r.id,
          createdAt: r.data.createdAt,
          winner: r.data.winner,
          reason: r.data.reason,
          mode: r.data.mode,
          players: r.data.players.map(({ id, name, role }) => ({
            id,
            name,
            role,
          })),
        })),
      };
    if (pathname === "/api/memory/reviews" && method === "POST") {
      const data = archiveGame(body.game);
      const existing = await archives.get("review", data.gameId);
      // 旧版档案没有请求日志；本机仍有原局时补全一次。
      if (existing && !existing.data.state)
        return archives.update(
          "review",
          data.gameId,
          { ...data, createdAt: existing.data.createdAt },
          existing.revision,
        );
      return archives.create("review", data.gameId, data);
    }
    const detail = pathname.match(
      /^\/api\/memory\/reviews\/([a-zA-Z0-9:_-]+)$/,
    );
    if (detail && method === "GET") {
      const record = await archives.get("review", checkId(detail[1]));
      if (!record) throw new StorageError("档案不存在。", 404);
      return record;
    }
    const analyze = pathname.match(
      /^\/api\/memory\/reviews\/([a-zA-Z0-9:_-]+)\/analyze$/,
    );
    if (analyze && method === "POST") {
      const id = checkId(analyze[1]);
      if (!Number.isInteger(body.actor) || body.actor < 0 || body.actor > 6)
        throw new StorageError("复盘座位无效。", 400);
      const key = `${id}:${body.actor}`;
      if (pending.has(key)) return pending.get(key);
      const operation = (async () => {
        const record = await archives.get("review", id);
        if (!record) throw new StorageError("请先归档此局。", 404);
        if (record.data.mode === "demo")
          throw new StorageError("演示对局不用于提炼真实模型经验。", 400);
        if (body.actor >= record.data.players.length)
          throw new StorageError("复盘座位无效。", 400);
        return analyzeRecord(record, body.actor, body.config);
      })();
      pending.set(key, operation);
      try {
        return await operation;
      } finally {
        pending.delete(key);
      }
    }
    if (pathname === "/api/memory/export" && method === "GET")
      return {
        format: "avalon-experiences-v2",
        exportedAt: new Date().toISOString(),
        records: await store.list("experience"),
      };
    if (pathname === "/api/memory/import" && method === "POST") {
      const records = validateBundle(body);
      const result = await store.importRecords(records);
      return {
        ...result,
        compression: await compress(
          records.map((r) => r.data.pool),
          body.compressionConfig,
        ),
      };
    }
    throw new StorageError("存储接口不存在或请求方法不支持。", 404);
  };
}
