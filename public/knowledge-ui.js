import { ROLES } from "./engine.js";
import { resolveConfig } from "./controller.js";
import { runReviewBatch } from "./review-batch.js";

const $ = (id) => document.getElementById(id);
const escape = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const pools = {
  general: "通用",
  ...Object.fromEntries(
    Object.entries(ROLES).map(([key, role]) => [key, role.name]),
  ),
};
export async function memoryRequest(route, { method = "GET", body } = {}) {
  const response = await fetch(`/api/memory/${route}`, {
    method,
    headers: { "Content-Type": "application/json", "X-Avalon-Local": "1" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await response
    .json()
    .catch(() => ({ error: "经验库服务未返回有效 JSON。" }));
  if (!response.ok) throw new Error(data.error || "经验库操作失败。");
  return data;
}
export class KnowledgeUI {
  constructor(controller, notify) {
    Object.assign(this, {
      controller,
      notify,
      experiences: [],
      reviews: [],
      drafts: new Map(),
      details: new Map(),
      archives: new Map(),
      reviewFailures: new Map(),
      pending: false,
    });
    $("knowledge").addEventListener("click", () => this.open());
    $("memory-refresh").addEventListener("click", () => this.load());
    $("review-all").addEventListener("click", () =>
      this.analyzeActors(this.selected()?.players.map((p) => p.id) || []),
    );
    $("review-select").addEventListener("change", () => {
      $("review-progress").hidden = true;
      this.renderReview();
      this.loadDetail();
    });
    $("pool-filter").innerHTML =
      '<option value="all">全部身份</option>' + this.options();
    $("experience-pool").innerHTML = this.options();
    $("pool-filter").addEventListener("change", () => this.renderExperiences());
    $("experience-list").addEventListener("click", (e) =>
      this.editExperience(e),
    );
    $("review-content").addEventListener("click", (e) => this.reviewAction(e));
    $("review-content").addEventListener("input", (e) => this.updateDraft(e));
    $("review-content").addEventListener("change", (e) => this.updateDraft(e));
    $("experience-form").addEventListener("submit", (e) =>
      this.addExperience(e),
    );
    $("memory-export").addEventListener("click", () => this.export());
    $("memory-import").addEventListener("change", (e) => this.import(e));
    $("tab-archives").addEventListener("click", () => this.tab("archives"));
    $("tab-experiences").addEventListener("click", () =>
      this.tab("experiences"),
    );
    $("compression-retry").addEventListener("click", () =>
      this.retryCompression(),
    );
    this.tab("archives");
    this.refreshStatus();
  }
  compressionConfig() {
    const { baseUrl, apiKey, model, jsonMode } = this.controller.config;
    return { baseUrl, apiKey, model, jsonMode };
  }
  reportCompression(result) {
    const outcomes = result.compression || [];
    const failed = outcomes.filter((r) => r.status === "failed");
    const done = outcomes.filter((r) => r.status === "compressed");
    if (failed.length)
      this.message(
        "新增经验已保存；" +
          failed
            .map((r) => `${pools[r.pool]}压缩未完成：${r.error}`)
            .join("；"),
      );
    else if (done.length)
      this.notify(
        done.map((r) => `${pools[r.pool]} ${r.before} → 5 条`).join("；") +
          "，自动压缩已完成",
      );
  }
  async retryCompression() {
    const button = $("compression-retry");
    button.disabled = true;
    this.message("正在使用全局模型压缩超限经验池…");
    try {
      const result = await memoryRequest("compress", {
        method: "POST",
        body: { compressionConfig: this.compressionConfig() },
      });
      await this.load();
      this.reportCompression(result);
    } catch (e) {
      this.message(e.message);
    } finally {
      button.disabled = false;
    }
  }
  options(selected) {
    return Object.entries(pools)
      .map(
        ([key, name]) =>
          `<option value="${key}" ${key === selected ? "selected" : ""}>${name}</option>`,
      )
      .join("");
  }
  tab(name) {
    const bank = name === "experiences";
    $("archives-section").hidden = bank;
    $("experiences-section").hidden = !bank;
    $("manual-section").hidden = !bank;
    document
      .querySelectorAll("[data-experience-tool]")
      .forEach((e) => (e.hidden = !bank));
    for (const key of ["archives", "experiences"]) {
      const active = key === name;
      $("tab-" + key).className = "button " + (active ? "primary" : "subtle");
      $("tab-" + key).setAttribute("aria-pressed", String(active));
    }
  }
  selected() {
    return this.reviews.find((r) => r.id === $("review-select").value);
  }
  message(text = "") {
    $("memory-error").textContent = text;
    $("memory-error").hidden = !text;
  }
  async refreshStatus() {
    try {
      const s = await memoryRequest("status");
      $("knowledge-status").textContent =
        `${s.provider === "json" ? "本地 JSON" : "Supabase"} · ${s.experiences} 条正式经验`;
      $("memory-provider").textContent =
        `档案：本机 · 经验：${s.provider === "json" ? "本地 JSON" : "Supabase"}`;
    } catch (e) {
      $("knowledge-status").textContent = "经验库未连接";
      this.message(e.message);
    }
  }
  sync(game) {
    if (
      game?.phase === "ended" &&
      game.mode === "live" &&
      !this.archives.has(game.id) &&
      !this.controller.readOnly
    )
      this.archive(game).catch(() => {});
  }
  archive(game) {
    const request = memoryRequest("reviews", {
      method: "POST",
      body: { game },
    });
    this.archives.set(game.id, request);
    return request
      .then(() => {
        $("knowledge-status").textContent = "单局档案已保存在本机";
      })
      .catch((e) => {
        this.message(e.message);
        $("knowledge-status").textContent = "本机归档失败 · 打开档案重试";
        throw e;
      });
  }
  async snapshot() {
    return (await memoryRequest("snapshot")).experiences;
  }
  async open() {
    if (!$("memory-dialog").open) $("memory-dialog").showModal();
    const g = this.controller.game;
    if (g?.phase === "ended" && g.mode === "live" && !this.controller.readOnly)
      try {
        await this.archive(g);
      } catch {}
    await this.load();
  }
  async load() {
    this.message("");
    try {
      const [e, r] = await Promise.all([
        memoryRequest("experiences"),
        memoryRequest("reviews"),
      ]);
      this.experiences = e.records;
      this.reviews = r.records;
      const selected = $("review-select").value || this.controller.game?.id;
      $("review-select").innerHTML =
        '<option value="">选择本机已结束的对局</option>' +
        this.reviews
          .slice()
          .reverse()
          .map(
            (r) =>
              `<option value="${escape(r.id)}">${escape(new Date(r.createdAt).toLocaleString("zh-CN"))} · ${r.winner === "good" ? "正义" : "邪恶"}获胜 · ${escape(r.id.slice(0, 8))}</option>`,
          )
          .join("");
      if (this.reviews.some((r) => r.id === selected))
        $("review-select").value = selected;
      this.renderExperiences();
      this.renderReview();
      if (selected) this.details.delete(selected);
      await this.loadDetail();
      await this.refreshStatus();
    } catch (e) {
      this.message(e.message);
    }
  }
  async loadDetail() {
    const r = this.selected();
    if (!r || this.details.has(r.id)) return;
    try {
      const d = await memoryRequest(`reviews/${encodeURIComponent(r.id)}`);
      this.details.set(r.id, d.data);
      if (this.selected()?.id === r.id) this.renderReview();
    } catch (e) {
      this.message(e.message);
    }
  }
  renderExperiences() {
    const list = this.experiences
      .filter(
        (r) =>
          $("pool-filter").value === "all" ||
          r.data.pool === $("pool-filter").value,
      )
      .slice()
      .reverse();
    $("experience-count").textContent = `${list.length} 条`;
    const counts = Object.fromEntries(
      Object.keys(pools).map((pool) => [
        pool,
        this.experiences.filter((r) => r.data.pool === pool).length,
      ]),
    );
    $("pool-counts").textContent = Object.entries(counts)
      .map(([pool, count]) => `${pools[pool]} ${count}/10`)
      .join(" · ");
    $("compression-retry").hidden = !Object.values(counts).some((n) => n > 10);
    $("experience-list").innerHTML =
      list
        .map(
          (r) =>
            `<article class="experience-card" data-record="${escape(r.id)}"><label>适用身份<select data-edit-pool>${this.options(r.data.pool)}</select></label><label>经验内容<textarea data-edit-text maxlength="800">${escape(r.data.text)}</textarea></label><div class="experience-actions"><button class="button subtle" data-save-exp="${escape(r.id)}">保存修改</button><button class="text-button" data-delete-exp="${escape(r.id)}">删除</button></div></article>`,
        )
        .join("") ||
      '<p class="muted">还没有正式经验。手动添加，或从单局复盘中审核保存。</p>';
  }
  async editExperience(event) {
    const button = event.target.closest("[data-save-exp],[data-delete-exp]");
    if (!button) return;
    const id = button.dataset.saveExp || button.dataset.deleteExp,
      r = this.experiences.find((r) => r.id === id);
    if (!r) return;
    button.disabled = true;
    try {
      const card = button.closest("[data-record]");
      const result = await memoryRequest(
        `experiences/${encodeURIComponent(id)}`,
        {
          method: button.dataset.deleteExp ? "DELETE" : "PATCH",
          body: {
            compressionConfig: this.compressionConfig(),
            revision: r.revision,
            pool: card.querySelector("[data-edit-pool]").value,
            text: card.querySelector("[data-edit-text]").value,
          },
        },
      );
      await this.load();
      this.notify("正式经验已更新，将在新局生效");
      this.reportCompression(result);
    } catch (e) {
      this.message(e.message);
      button.disabled = false;
    }
  }
  async addExperience(event) {
    event.preventDefault();
    $("add-experience").disabled = true;
    try {
      const result = await memoryRequest("experiences", {
        method: "POST",
        body: {
          compressionConfig: this.compressionConfig(),
          pool: $("experience-pool").value,
          text: $("experience-text").value,
        },
      });
      $("experience-form").reset();
      await this.load();
      this.notify("已保存正式经验，将在新局生效");
      this.reportCompression(result);
    } catch (e) {
      this.message(e.message);
    } finally {
      $("add-experience").disabled = false;
    }
  }
  renderReview() {
    const r = this.selected();
    $("review-select").disabled = this.pending;
    $("memory-refresh").disabled = this.pending;
    $("memory-import").disabled = this.pending;
    $("review-all").hidden = !r;
    if (!r) {
      $("review-budget").textContent = "";
      $("review-content").innerHTML =
        '<p class="muted">真实对局结束后，完整档案自动保存在本机。选择一局手动复盘，再审核经验。</p>';
      return;
    }
    const detail = this.details.get(r.id);
    const done = r.players.filter(
        (p) =>
          this.drafts.has(`${r.id}:${p.id}`) ||
          detail?.automation?.actors?.[p.id],
      ).length,
      remaining = r.players.length - done;
    $("review-all").disabled = this.pending || !remaining || r.mode === "demo";
    $("review-all").textContent = this.pending
      ? "正在复盘…"
      : remaining
        ? `一键复盘${done ? "剩余 " + remaining + " 位" : "整局"}`
        : "本页已复盘整局";
    $("review-budget").textContent =
      `已完成 ${done}/${r.players.length} 位 · 最多再调用 ${remaining} 次模型。${detail?.automation ? "自动复盘总结及进度保存在本机，刷新后保留。" : "普通复盘与未保存建议只在页面暂存，刷新后丢弃。"}`;
    const full = detail
      ? `<details class="archive-details"><summary>查看本局完整档案 · 仅在本机</summary><p>任务结果、公开与私密事件、个人对话、笔记、冻结经验及请求日志</p><pre>${escape(JSON.stringify(detail, null, 2))}</pre></details>`
      : "";
    $("review-content").innerHTML =
      `<p>${escape(r.reason)}</p>${full}` +
      r.players
        .map((p) => {
          const key = `${r.id}:${p.id}`,
            d = this.drafts.get(key),
            failure = this.reviewFailures.get(key);
          const automatic = detail?.automation?.actors?.[p.id];
          if (automatic)
            return `<article class="experience-card"><h3>${escape(p.name)} · ${ROLES[p.role].name}</h3><p class="review-summary">${escape(automatic.analysis.summary)}</p><p class="muted small">全自动复盘 · ${automatic.saved ? "经验已自动保存" : "等待自动保存经验"} · 总结保存在本机档案</p>${automatic.analysis.experiences.map((e) => `<p>${escape(pools[e.pool])}：${escape(e.text)}</p>`).join("")}</article>`;
          return `<article class="experience-card" data-actor="${p.id}"><h3>${escape(p.name)} · ${ROLES[p.role].name}</h3>${d ? `<p class="review-summary">${escape(d.summary)}</p>${d.experiences.map((e, i) => `<div class="review-draft" data-draft="${i}"><label><input type="checkbox" data-draft-select ${e.selected ? "checked" : ""} ${e.saved ? "disabled" : ""}> ${e.saved ? "已保存为正式经验" : "审核后勾选保存"}</label><select aria-label="建议适用身份" data-draft-pool ${e.saved ? "disabled" : ""}>${this.options(e.pool)}</select><textarea aria-label="建议经验内容" data-draft-text maxlength="800" ${e.saved ? "disabled" : ""}>${escape(e.text)}</textarea></div>`).join("")}${d.experiences.length ? `<button class="button primary" data-save-drafts="${p.id}" ${this.pending ? "disabled" : ""}>保存勾选经验</button>` : '<p class="muted small">此角色未提炼出经验。</p>'}` : `${failure ? `<p class="review-failure">${escape(failure)}</p>` : ""}<button class="button subtle" data-analyze="${p.id}" ${this.pending || r.mode === "demo" ? "disabled" : ""}>${failure ? "重试此角色" : "复盘并提炼经验"} · 调用 1 次模型</button>`}</article>`;
        })
        .join("");
  }
  updateDraft(event) {
    const node = event.target.closest("[data-draft]");
    if (!node) return;
    const actor = Number(node.closest("[data-actor]").dataset.actor),
      e = this.drafts.get(`${this.selected().id}:${actor}`).experiences[
        Number(node.dataset.draft)
      ];
    e.text = node.querySelector("[data-draft-text]").value;
    e.pool = node.querySelector("[data-draft-pool]").value;
    e.selected = node.querySelector("[data-draft-select]").checked;
  }
  async reviewAction(event) {
    const analyze = event.target.closest("[data-analyze]");
    if (analyze && !this.pending)
      return this.analyzeActors([Number(analyze.dataset.analyze)]);
    const save = event.target.closest("[data-save-drafts]");
    if (!save || this.pending) return;
    const d = this.drafts.get(
      `${this.selected().id}:${save.dataset.saveDrafts}`,
    );
    const selected = d.experiences.filter((e) => e.selected && !e.saved);
    if (!selected.length) {
      this.notify("请先勾选要保存的经验");
      return;
    }
    save.disabled = true;
    this.message("");
    try {
      const result = await memoryRequest("experiences/batch", {
        method: "POST",
        body: {
          compressionConfig: this.compressionConfig(),
          experiences: selected.map(({ id, pool, text }) => ({
            id,
            pool,
            text,
          })),
        },
      });
      for (const e of selected) {
        e.saved = true;
        e.selected = false;
      }
      await this.load();
      this.notify("已保存勾选经验，将在新局生效");
      this.reportCompression(result);
    } catch (e) {
      this.message(e.message);
      this.renderReview();
    }
  }
  async analyzeActors(actors) {
    const r = this.selected();
    if (!r || this.pending || r.mode === "demo") return;
    this.pending = true;
    this.message("");
    $("review-progress").hidden = false;
    this.renderReview();
    try {
      const result = await runReviewBatch({
        reviewId: r.id,
        actors,
        completedActors: r.players
          .filter(
            (p) =>
              this.drafts.has(`${r.id}:${p.id}`) ||
              this.details.get(r.id)?.automation?.actors?.[p.id],
          )
          .map((p) => p.id),
        configFor: (actor) => resolveConfig(this.controller.config, actor),
        request: memoryRequest,
        onProgress: (progress) => {
          const key = `${r.id}:${progress.actor}`;
          if (progress.status === "success") {
            this.drafts.set(key, {
              ...progress.analysis,
              experiences: progress.analysis.experiences.map((e) => ({
                ...e,
                id: crypto.randomUUID(),
                selected: false,
                saved: false,
              })),
            });
            this.reviewFailures.delete(key);
          }
          if (progress.status === "failed")
            this.reviewFailures.set(key, progress.error);
          $("review-progress").textContent =
            progress.status === "running"
              ? `正在复盘 ${progress.actor + 1} 号 · ${progress.done}/${progress.total}`
              : `已处理 ${progress.done}/${progress.total} 位${progress.error ? " · 此角色失败，继续其他角色" : ""}`;
          this.renderReview();
        },
      });
      $("review-progress").textContent =
        `完成 ${result.completed.length} 位，失败 ${result.failed.length} 位。结果仅在本页暂存，请审核并勾选保存经验。`;
    } catch (e) {
      this.message(e.message);
      $("review-progress").hidden = true;
    } finally {
      this.pending = false;
      this.renderReview();
    }
  }
  async export() {
    this.message("");
    try {
      const data = await memoryRequest("export");
      const url = URL.createObjectURL(
        new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }),
      );
      const a = document.createElement("a");
      a.href = url;
      a.download = "avalon-knowledge.json";
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      this.message(error.message);
    }
  }
  async import(event) {
    const file = event.target.files[0];
    if (!file) return;
    this.message("");
    try {
      if (file.size > 8 * 1024 * 1024)
        throw new Error("请选择 8 MB 以内的经验库文件。");
      const result = await memoryRequest("import", {
        method: "POST",
        body: {
          ...JSON.parse(await file.text()),
          compressionConfig: this.compressionConfig(),
        },
      });
      await this.load();
      this.notify(
        `已导入 ${result.imported} 条，已有 ${result.skipped} 条保留原值`,
      );
      this.reportCompression(result);
    } catch (error) {
      this.message(error.message);
    } finally {
      event.target.value = "";
    }
  }
}
