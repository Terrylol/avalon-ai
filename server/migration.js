import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JsonStorage, createStorage, StorageError } from "./storage.js";
import { validateRecord, experienceData } from "./knowledge.js";

export function createMemoryServices(env = process.env, request = fetch) {
  const directory = path.resolve(
    env.MEMORY_DATA_DIR || fileURLToPath(new URL("../data/", import.meta.url)),
  );
  const store = createStorage(env, request);
  const archives = new JsonStorage(directory, "matches.json");
  const fingerprint = createHash("sha256")
    .update(store.provider + ":" + (store.url || store.file))
    .digest("hex")
    .slice(0, 16);
  const markers = new JsonStorage(directory, "migrations.json");
  let ready, archivesReady;
  async function migrate(localOnly = false) {
    const marker = localOnly ? "local-archives" : fingerprint;
    if (await markers.get("review", marker)) return;
    let legacy = [];
    try {
      const source = JSON.parse(
        await readFile(path.join(directory, "knowledge.json"), "utf8"),
      );
      if (source.version !== 1 || !Array.isArray(source.records))
        throw new Error("格式错误");
      legacy = source.records;
    } catch (error) {
      if (error.code !== "ENOENT")
        throw new StorageError(
          "旧经验文件无法读取，已保留原文件。请检查后重试。",
        );
    }
    if (!localOnly && store.provider === "supabase")
      legacy.push(...(await store.legacyRecords()));
    if (legacy.length) {
      await mkdir(path.join(directory, "backups"), { recursive: true });
      await writeFile(
        path.join(
          directory,
          "backups",
          `knowledge-v1-${Date.now()}-${randomUUID()}.json`,
        ),
        JSON.stringify({ version: 1, records: legacy }, null, 2),
        { mode: 0o600, flag: "wx" },
      );
      const reviews = legacy
        .filter((r) => r.kind === "review")
        .map(validateRecord);
      const experiences = legacy
        .filter((r) => r.kind === "experience" && r.data.status === "enabled")
        .map((r) => ({ ...r, data: experienceData(r.data) }));
      await archives.importRecords(reviews);
      if (!localOnly) await store.importRecords(experiences);
    }
    await markers.create("review", marker, { migrated: true });
  }
  return {
    store,
    archives,
    initializeArchives() {
      return (archivesReady ||= migrate(true).catch((error) => {
        archivesReady = null;
        throw error;
      }));
    },
    initialize() {
      return (ready ||= migrate().catch((error) => {
        ready = null;
        throw error;
      }));
    },
  };
}
