import { mkdir, readFile, open, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

const kinds = ["experience", "review"];
const queues = new Map();
const empty = () => ({ version: 2, records: [] });
export class StorageError extends Error {
  constructor(message, status = 503) {
    super(message);
    this.status = status;
  }
}
function checkKind(kind) {
  if (!kinds.includes(kind)) throw new StorageError("未知的数据类型。", 400);
}
function envelope(kind, id, data) {
  checkKind(kind);
  return {
    kind,
    id,
    revision: 1,
    data: structuredClone(data),
    updatedAt: new Date().toISOString(),
  };
}

function importedRecord(record) {
  const result = envelope(record.kind, record.id, record.data);
  if (record.revision !== undefined) {
    if (!Number.isSafeInteger(record.revision) || record.revision < 1)
      throw new StorageError("导入记录版本无效。", 400);
    result.revision = record.revision;
  }
  if (record.updatedAt !== undefined) {
    if (
      typeof record.updatedAt !== "string" ||
      !Number.isFinite(Date.parse(record.updatedAt))
    )
      throw new StorageError("导入记录更新时间无效。", 400);
    result.updatedAt = new Date(record.updatedAt).toISOString();
  }
  return result;
}

export class JsonStorage {
  provider = "json";
  constructor(directory, filename = "experiences.json") {
    this.file = path.resolve(directory, filename);
  }
  async read() {
    try {
      const data = JSON.parse(await readFile(this.file, "utf8"));
      if (data.version !== 2 || !Array.isArray(data.records))
        throw new Error("格式不兼容");
      return data;
    } catch (error) {
      if (error.code === "ENOENT") return empty();
      throw new StorageError(
        "本地经验文件无法读取，请检查文件内容和权限；原文件已保留。",
      );
    }
  }
  async write(data) {
    await mkdir(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${randomUUID()}.tmp`;
    let handle;
    try {
      handle = await open(temp, "wx", 0o600);
      await handle.writeFile(JSON.stringify(data, null, 2), "utf8");
      await handle.sync();
      await handle.close();
      handle = null;
      await rename(temp, this.file);
    } catch {
      throw new StorageError(
        "本地经验文件写入失败，请检查磁盘空间和目录权限。",
      );
    } finally {
      if (handle) await handle.close().catch(() => {});
      await unlink(temp).catch(() => {});
    }
  }
  async change(fn) {
    const previous = queues.get(this.file) || Promise.resolve();
    const operation = previous
      .catch(() => {})
      .then(async () => {
        const data = await this.read();
        const result = fn(data);
        await this.write(data);
        return structuredClone(result);
      });
    queues.set(this.file, operation);
    try {
      return await operation;
    } finally {
      if (queues.get(this.file) === operation) queues.delete(this.file);
    }
  }
  async list(kind) {
    checkKind(kind);
    return (await this.read()).records.filter((r) => r.kind === kind);
  }
  async get(kind, id) {
    return (await this.list(kind)).find((r) => r.id === id) || null;
  }
  async exportRecords() {
    return (await this.read()).records;
  }
  create(kind, id, value) {
    return this.change((state) => {
      const existing = state.records.find(
        (r) => r.kind === kind && r.id === id,
      );
      if (existing) return existing;
      const record = envelope(kind, id, value);
      state.records.push(record);
      return record;
    });
  }
  update(kind, id, value, revision) {
    return this.change((state) => {
      const index = state.records.findIndex(
        (r) => r.kind === kind && r.id === id,
      );
      if (index < 0) throw new StorageError("记录不存在。", 404);
      if (state.records[index].revision !== revision)
        throw new StorageError("记录已被更新，请刷新经验库后再操作。", 409);
      state.records[index] = {
        ...state.records[index],
        data: structuredClone(value),
        revision: revision + 1,
        updatedAt: new Date().toISOString(),
      };
      return state.records[index];
    });
  }
  delete(kind, id, revision) {
    return this.change((state) => {
      const index = state.records.findIndex(
        (r) => r.kind === kind && r.id === id,
      );
      if (index < 0) return { deleted: true };
      if (state.records[index].revision !== revision)
        throw new StorageError("记录已被更新，请刷新后再删除。", 409);
      state.records.splice(index, 1);
      return { deleted: true };
    });
  }
  replacePool(pool, expected, experiences) {
    return this.change((state) => {
      const current = state.records.filter(
        (r) => r.kind === "experience" && r.data.pool === pool,
      );
      const signature = (rows) =>
        JSON.stringify(
          rows
            .map((r) => ({ id: r.id, revision: r.revision, data: r.data }))
            .sort((a, b) => a.id.localeCompare(b.id)),
        );
      if (signature(current) !== signature(expected))
        throw new StorageError(
          "经验池已发生变化，已放弃压缩替换，请重试。",
          409,
        );
      const replacements = experiences.map((data) =>
        envelope("experience", randomUUID(), data),
      );
      state.records = state.records
        .filter((r) => r.kind !== "experience" || r.data.pool !== pool)
        .concat(replacements);
      return { replaced: current.length, count: replacements.length };
    });
  }
  importRecords(records) {
    const incoming = records.map(importedRecord);
    return this.change((state) => {
      let imported = 0;
      const ids = new Set(state.records.map((r) => `${r.kind}:${r.id}`));
      for (const r of incoming) {
        if (ids.has(`${r.kind}:${r.id}`)) continue;
        state.records.push(r);
        ids.add(`${r.kind}:${r.id}`);
        imported++;
      }
      return { imported, skipped: records.length - imported };
    });
  }
}

function fromRow(row) {
  return {
    kind: row.kind,
    id: row.id,
    data: row.data,
    revision: row.revision,
    updatedAt: row.updated_at,
  };
}
export class SupabaseStorage {
  provider = "supabase";
  constructor({ url, key, request = fetch, table = "avalon_experiences" }) {
    if (!url || !key)
      throw new StorageError(
        "Supabase 存储需要 SUPABASE_URL 和 SUPABASE_SECRET_KEY（或旧版 SERVICE_ROLE_KEY）。",
      );
    const parsed = new URL(url);
    if (
      !["https:", "http:"].includes(parsed.protocol) ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    )
      throw new StorageError("SUPABASE_URL 无效。");
    this.table = table;
    this.url = url.replace(/\/$/, "");
    this.key = key;
    this.request = request;
  }
  async call(
    route,
    { method = "GET", body, prefer, allowMissing = false } = {},
  ) {
    let response;
    try {
      response = await this.request(`${this.url}/rest/v1/${route}`, {
        method,
        signal: AbortSignal.timeout(15_000),
        headers: {
          apikey: this.key,
          ...(this.key.startsWith("sb_secret_")
            ? {}
            : { Authorization: `Bearer ${this.key}` }),
          "Content-Type": "application/json",
          ...(prefer ? { Prefer: prefer } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new StorageError("无法连接 Supabase。请检查网络和服务端配置。");
    }
    if (allowMissing && response.status === 404) return null;
    if (!response.ok)
      throw new StorageError(
        `Supabase 读写失败（HTTP ${response.status}）。请检查服务端密钥、表权限，并确认已执行 schema.sql。`,
      );
    const text = await response.text();
    try {
      return text ? JSON.parse(text) : null;
    } catch {
      throw new StorageError("Supabase 返回了无效的数据。");
    }
  }
  async list(kind) {
    checkKind(kind);
    const result = [];
    // PostgREST 默认有返回行数上限，分页避免导出时静默丢失记录。
    for (let offset = 0; ; offset += 500) {
      const rows = await this.call(
        `${this.table}?kind=eq.${kind}&order=id.asc&limit=500&offset=${offset}`,
      );
      result.push(...rows.map(fromRow));
      if (rows.length < 500) return result;
    }
  }
  async get(kind, id) {
    checkKind(kind);
    const rows = await this.call(
      `${this.table}?kind=eq.${kind}&id=eq.${encodeURIComponent(id)}&limit=1`,
    );
    return rows[0] ? fromRow(rows[0]) : null;
  }
  exportRecords() {
    return this.call("rpc/avalon_export_experiences", {
      method: "POST",
      body: {},
    });
  }
  async create(kind, id, data) {
    checkKind(kind);
    const rows = await this.call(`${this.table}?on_conflict=kind,id`, {
      method: "POST",
      prefer: "resolution=ignore-duplicates,return=representation",
      body: { kind, id, data, revision: 1 },
    });
    return rows[0] ? fromRow(rows[0]) : this.get(kind, id);
  }
  async update(kind, id, data, revision) {
    checkKind(kind);
    const rows = await this.call(
      `${this.table}?kind=eq.${kind}&id=eq.${encodeURIComponent(id)}&revision=eq.${revision}`,
      {
        method: "PATCH",
        prefer: "return=representation",
        body: {
          data,
          revision: revision + 1,
          updated_at: new Date().toISOString(),
        },
      },
    );
    if (!rows.length)
      throw new StorageError(
        "记录已被更新或不存在，请刷新经验库后再操作。",
        409,
      );
    return fromRow(rows[0]);
  }
  async delete(kind, id, revision) {
    checkKind(kind);
    const rows = await this.call(
      `${this.table}?kind=eq.${kind}&id=eq.${encodeURIComponent(id)}&revision=eq.${revision}`,
      { method: "DELETE", prefer: "return=representation" },
    );
    if (!rows.length && (await this.get(kind, id)))
      throw new StorageError("记录已被更新，请刷新后再删除。", 409);
    return { deleted: true };
  }
  async replacePool(pool, expected, experiences) {
    const result = await this.call("rpc/avalon_replace_experience_pool", {
      method: "POST",
      body: {
        target_pool: pool,
        expected: expected.map((r) => ({
          id: r.id,
          revision: r.revision,
          data: r.data,
        })),
        replacements: experiences.map((data) => ({ id: randomUUID(), data })),
      },
    });
    if (!result.replaced)
      throw new StorageError("经验池已发生变化，已放弃压缩替换，请重试。", 409);
    return result;
  }
  async legacyRecords() {
    const present = await this.call("avalon_memory?limit=1", {
      allowMissing: true,
    });
    if (present === null) return [];
    const result = [];
    for (let offset = 0; ; offset += 500) {
      const rows = await this.call(
        `avalon_memory?order=kind.asc,id.asc&limit=500&offset=${offset}`,
      );
      result.push(...rows.map(fromRow));
      if (rows.length < 500) return result;
    }
  }
  importRecords(records) {
    return this.call("rpc/avalon_import_experiences", {
      method: "POST",
      body: {
        incoming: records.map(importedRecord),
      },
    });
  }
}

export function createStorage(env = process.env, request = fetch) {
  const provider = env.MEMORY_STORAGE || "json";
  if (provider === "json")
    return new JsonStorage(
      env.MEMORY_DATA_DIR ||
        fileURLToPath(new URL("../data/", import.meta.url)),
    );
  if (provider === "supabase")
    return new SupabaseStorage({
      url: env.SUPABASE_URL,
      key: env.SUPABASE_SECRET_KEY || env.SUPABASE_SERVICE_ROLE_KEY,
      request,
    });
  throw new StorageError("MEMORY_STORAGE 只能是 json 或 supabase。");
}
