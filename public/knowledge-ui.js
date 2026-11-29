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
const NEW_EXPERIENCE = Symbol("newExperience");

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
      experienceDrafts: new Map(),
      activeActor: 0,
      activePool: "all",
      activeExperienceId: null,
      pending: false,
      saving: false,
      runningActor: null,
      reviewSignature: "",
      expandedSummaries: new Set(),
      loadVersion: 0,
    });
    $("knowledge").addEventListener("click", () => this.open());
    $("memory-refresh").addEventListener("click", () => this.load());
    $("tab-archives").addEventListener("click", () => this.tab("archives"));
    $("tab-experiences").addEventListener("click", () =>
      this.tab("experiences"),
    );
    $("review-select").addEventListener("change", () => {
      this.activeActor = 0;
      this.reviewSignature = "";
      $("review-progress").hidden = true;
      this.renderReview();
      this.loadDetail();
    });
    $("review-actors").addEventListener("click", (event) => {
      const b = event.target.closest("[data-review-actor]");
      if (!b) return;
      this.activeActor = Number(b.dataset.reviewActor);
      this.renderReview();
      $("review-content").scrollTop = 0;
    });
    $("review-all").addEventListener("click", () =>
      this.analyzeActors(this.selected()?.players.map((p) => p.id) || []),
    );
    $("review-generate").addEventListener("click", () =>
      this.analyzeActors([this.activeActor]),
    );
    $("review-save").addEventListener("click", () => this.saveDrafts());
    $("review-content").addEventListener("input", (e) => this.updateDraft(e));
    $("review-content").addEventListener("change", (e) => this.updateDraft(e));
    $("review-content").addEventListener("click", (event) => {
      if (!event.target.closest("[data-summary-toggle]")) return;
      const { key } = this.currentAnalysis();
      if (this.expandedSummaries.has(key)) this.expandedSummaries.delete(key);
      else this.expandedSummaries.add(key);
      this.renderReview();
    });
    $("archive-view").addEventListener("click", () => this.openArchive());
    $("experience-pool").innerHTML = this.options();
    $("pool-tabs").addEventListener("click", (event) => {
      const b = event.target.closest("[data-pool]");
      if (!b) return;
      this.activePool = b.dataset.pool;
      this.renderExperiences();
    });
    $("experience-list").addEventListener("click", (event) => {
      const b = event.target.closest("[data-experience]");
      if (b) this.selectExperience(b.dataset.experience);
    });
    $("experience-new").addEventListener("click", () =>
      this.selectExperience(NEW_EXPERIENCE),
    );
    $("experience-back").addEventListener("click", () => {
      this.activeExperienceId = null;
      this.renderExperiences();
    });
    $("experience-form").addEventListener("input", () =>
      this.updateExperienceDraft(),
    );
    $("experience-form").addEventListener("change", () =>
      this.updateExperienceDraft(),
    );
    $("experience-reload").addEventListener("click", async () => {
      const id = this.activeExperienceId;
      if (!id || id === NEW_EXPERIENCE || this.saving || this.pending) return;
      await this.load();
      this.experienceDrafts.delete(id);
      this.selectExperience(id);
    });
    $("experience-form").addEventListener("submit", (e) =>
      this.saveExperience(e),
    );
    $("experience-delete").addEventListener("click", () =>
      this.deleteExperience(),
    );
    $("memory-export").addEventListener("click", () => this.export());
    $("memory-import").addEventListener("change", (e) => this.import(e));
    $("compression-retry").addEventListener("click", () =>
      this.retryCompression(),
    );
    this.tab("archives");
    this.refreshStatus();
  }
  options(selected) {
    return Object.entries(pools)
      .map(
        ([key, name]) =>
          `<option value="${key}" ${key === selected ? "selected" : ""}>${name}</option>`,
      )
      .join("");
  }
  compressionConfig() {
    const { baseUrl, apiKey, model, jsonMode } = this.controller.config;
    return { baseUrl, apiKey, model, jsonMode };
  }
  reportCompression(result) {
    const failed = (result.compression || []).filter(
        (r) => r.status === "failed",
      ),
      done = (result.compression || []).filter(
        (r) => r.status === "compressed",
      );
    if (failed.length)
      this.message(
        "经验已保存；" +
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
    const b = $("compression-retry");
    b.disabled = true;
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
      b.disabled = false;
    }
  }
  tab(name) {
    const bank = name === "experiences";
    $("archives-section").hidden = bank;
    $("experiences-section").hidden = !bank;
    for (const key of ["archives", "experiences"])
      $("tab-" + key).setAttribute("aria-pressed", String(key === name));
    if (bank) this.renderExperiences();
    else this.renderReview();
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
        $("knowledge-status").textContent = "本机归档失败 · 打开复盘重试";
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
    const version = ++this.loadVersion;
    this.message("");
    try {
      const [e, r] = await Promise.all([
        memoryRequest("experiences"),
        memoryRequest("reviews"),
      ]);
      if (version !== this.loadVersion) return;
      this.experiences = e.records;
      this.reviews = r.records;
      const selected = $("review-select").value || this.controller.game?.id;
      const ordered = [...this.reviews].sort((a, b) =>
        b.createdAt.localeCompare(a.createdAt),
      );
      $("review-select").innerHTML =
        '<option value="">选择本机已结束的对局</option>' +
        ordered
          .map(
            (r) =>
              `<option value="${escape(r.id)}">${escape(new Date(r.createdAt).toLocaleString("zh-CN"))} · ${r.players.length}人 · ${r.winner === "good" ? "正义" : "邪恶"}获胜</option>`,
          )
          .join("");
      if (this.reviews.some((r) => r.id === selected))
        $("review-select").value = selected;
      else if (ordered[0]) {
        $("review-select").value = ordered[0].id;
        this.activeActor = 0;
      }
      this.renderExperiences();
      const id = this.selected()?.id;
      if (id) this.details.delete(id);
      this.renderReview();
      await this.loadDetail();
      if (version === this.loadVersion) await this.refreshStatus();
    } catch (e) {
      if (version === this.loadVersion) this.message(e.message);
    }
  }
  async loadDetail() {
    const r = this.selected();
    if (!r || this.details.has(r.id)) return;
    try {
      const record = await memoryRequest(`reviews/${encodeURIComponent(r.id)}`);
      this.details.set(r.id, record.data);
      if (this.selected()?.id === r.id) this.renderReview();
    } catch (e) {
      this.message(e.message);
    }
  }
  updateBusy() {
    for (const id of [
      "memory-refresh",
      "memory-import",
      "experience-new",
      "experience-back",
      "experience-pool",
      "experience-text",
      "experience-reload",
      "add-experience",
      "experience-delete",
    ])
      $(id).disabled = this.pending || this.saving;
    $("experience-back").disabled = this.saving;
  }
  currentAnalysis() {
    const r = this.selected(),
      key = r ? `${r.id}:${this.activeActor}` : "";
    return {
      r,
      key,
      draft: this.drafts.get(key),
      automatic: this.details.get(r?.id)?.automation?.actors?.[
        this.activeActor
      ],
    };
  }
  updateReviewActions() {
    const { r, draft, automatic } = this.currentAnalysis();
    const selected =
      draft?.experiences.filter((e) => e.selected && !e.saved).length || 0;
    const blocked =
      this.pending || this.saving || (!!r && !this.details.has(r.id));
    $("review-generate").hidden = !r || !!draft || !!automatic;
    $("review-generate").disabled = blocked || r?.mode === "demo";
    $("review-generate").textContent = this.reviewFailures.has(
      `${r?.id}:${this.activeActor}`,
    )
      ? "重试当前人物复盘"
      : "生成当前人物复盘";
    $("review-save").hidden =
      !draft || !draft.experiences.some((e) => !e.saved) || !!automatic;
    $("review-save").disabled = blocked || !selected;
    $("review-save").textContent = this.saving
      ? "正在保存…"
      : `保存选中经验${selected ? `（${selected}）` : ""}`;
    $("review-selection").textContent = automatic
      ? automatic.saved
        ? "经验已自动保存 · 总结保留在本机"
        : "等待全自动流程保存经验"
      : draft
        ? draft.experiences.some((e) => !e.saved)
          ? `已勾选 ${selected} 条 · 保存后用于未来新局`
          : "本人物的经验已保存"
        : "生成后可编辑建议，再勾选保存";
  }
  renderReview() {
    this.updateBusy();
    const r = this.selected();
    $("review-select").disabled = this.pending || this.saving;
    $("memory-refresh").disabled = this.pending || this.saving;
    $("memory-import").disabled = this.pending || this.saving;
    $("review-all").hidden = !r;
    $("archive-view").disabled = !r || !this.details.has(r.id);
    if (!r) {
      $("review-budget").textContent = "单局档案自动保存在本机。";
      $("review-actors").innerHTML = "";
      this.actorRosterId = null;
      $("review-content").innerHTML =
        '<div class="workspace-empty"><span aria-hidden="true">◈</span><h3>还没有可复盘的对局</h3><p>真实对局结束后会自动归档。<br>选择一局，再选择一位人物生成复盘。</p></div>';
      this.reviewSignature = "";
      this.updateReviewActions();
      return;
    }
    if (!r.players.some((p) => p.id === this.activeActor))
      this.activeActor = r.players[0].id;
    const detail = this.details.get(r.id),
      done = r.players.filter(
        (p) =>
          this.drafts.has(`${r.id}:${p.id}`) ||
          detail?.automation?.actors?.[p.id],
      ).length,
      remaining = r.players.length - done;
    $("review-all").disabled =
      this.pending || this.saving || !remaining || !detail || r.mode === "demo";
    $("review-all").textContent = this.pending
      ? "复盘进行中…"
      : remaining
        ? `一键复盘${done ? `剩余 ${remaining} 位` : "整局"}`
        : "全员已复盘";
    $("review-budget").textContent =
      `${r.reason} · 已复盘 ${done}/${r.players.length} 位。${detail?.automation ? "自动总结保存在本机。" : "普通复盘仅本页暂存，刷新后丢弃。"}`;
    if (this.actorRosterId !== r.id) {
      $("review-actors").innerHTML = r.players
        .map(
          (p) =>
            `<button data-review-actor="${p.id}" aria-pressed="false" class="review-person"><span class="review-person-name">${p.id + 1}号 ${escape(p.name)}</span><span>${ROLES[p.role].name} <i></i></span></button>`,
        )
        .join("");
      this.actorRosterId = r.id;
    }
    for (const p of r.players) {
      const key = `${r.id}:${p.id}`,
        complete = !!(
          this.drafts.has(key) || detail?.automation?.actors?.[p.id]
        );
      const status =
        this.runningActor === p.id
          ? "生成中"
          : this.reviewFailures.has(key)
            ? "可重试"
            : complete
              ? "已复盘"
              : "未复盘";
      const button = $("review-actors").querySelector(
        `[data-review-actor="${p.id}"]`,
      );
      button.setAttribute("aria-pressed", String(p.id === this.activeActor));
      button.classList.toggle("complete", complete);
      button.querySelector("i").textContent = `· ${status}`;
    }
    const p = r.players.find((p) => p.id === this.activeActor),
      { key, draft, automatic } = this.currentAnalysis(),
      failure = this.reviewFailures.get(key);
    // 输入直接更新草稿；其他人物的批量进度不重建当前编辑区，避免打断输入焦点。
    const signature = JSON.stringify([
      r.id,
      p.id,
      draft?.summary,
      draft?.experiences.map((e) => [e.id, e.saved]),
      automatic,
      this.expandedSummaries.has(key),
      failure,
      this.runningActor === p.id,
    ]);
    if (signature !== this.reviewSignature) {
      this.reviewSignature = signature;
      const title = `<div class="review-person-heading"><div><p class="eyebrow">${p.id + 1}号 · ${ROLES[p.role].name}</p><h3>${escape(p.name)}的复盘</h3></div><span class="muted small">${automatic ? "自动总结" : "人工审核"}</span></div>`;
      if (automatic)
        $("review-content").innerHTML =
          title +
          `${this.summaryMarkup(automatic.analysis.summary, key)}<section><h4>本局生成的经验</h4>${automatic.analysis.experiences.map((e) => `<article class="saved-suggestion"><span>${escape(pools[e.pool])}</span><p>${escape(e.text)}</p></article>`).join("") || '<p class="muted small">此人物未生成经验。</p>'}<p class="muted small">${automatic.saved ? "已由全自动流程保存；后续可能经过合并或编辑，请到经验库查看当前版本。" : "经验尚未保存，请恢复全自动流程继续。"}</p></section>`;
      else if (draft)
        $("review-content").innerHTML =
          title +
          `${this.summaryMarkup(draft.summary, key)}<section data-actor="${p.id}"><h4>经验建议 <span class="muted small">${draft.experiences.length} 条</span></h4>${draft.experiences.map((e, i) => `<article class="review-draft" data-draft="${i}"><div class="draft-heading"><label><input type="checkbox" data-draft-select ${e.selected ? "checked" : ""} ${e.saved ? "disabled" : ""}>${e.saved ? "已保存" : "采用这条建议"}</label><select aria-label="建议适用身份" data-draft-pool ${e.saved ? "disabled" : ""}>${this.options(e.pool)}</select></div><textarea aria-label="建议经验内容" data-draft-text maxlength="800" ${e.saved ? "disabled" : ""}>${escape(e.text)}</textarea></article>`).join("") || '<p class="muted">此人物未提炼出可复用经验。</p>'}</section>`;
      else
        $("review-content").innerHTML =
          title +
          `<div class="workspace-empty review-waiting"><span aria-hidden="true">${this.runningActor === p.id ? "◌" : "✧"}</span><h3>${this.runningActor === p.id ? "正在生成复盘…" : failure ? "这次复盘未完成" : "从这个人物的视角回看对局"}</h3><p>${failure ? escape(failure) : "模型会根据当时可见的信息评价关键决策，<br>并给出最多三条可编辑的经验建议。"}</p><p class="muted small">${r.mode === "demo" ? "演示对局不用于提炼经验。" : "生成当前人物复盘会调用一次该座位配置的模型。"}</p></div>`;
    }
    this.updateReviewActions();
  }
  summaryMarkup(summary, key) {
    const long = summary.length > 160,
      expanded = this.expandedSummaries.has(key);
    return `<section class="review-summary-block"><div class="summary-heading"><h4>角色总结</h4>${long ? `<button class="text-button" data-summary-toggle aria-expanded="${expanded}">${expanded ? "收起" : "展开全文"}</button>` : ""}</div><p class="review-summary ${long && !expanded ? "summary-collapsed" : ""}">${escape(summary)}</p></section>`;
  }
  updateDraft(event) {
    const node = event.target.closest("[data-draft]");
    if (!node) return;
    const { draft } = this.currentAnalysis();
    const e = draft?.experiences[Number(node.dataset.draft)];
    if (!e || e.saved) return;
    e.text = node.querySelector("[data-draft-text]").value;
    e.pool = node.querySelector("[data-draft-pool]").value;
    e.selected = node.querySelector("[data-draft-select]").checked;
    this.updateReviewActions();
  }
  async saveDrafts() {
    if (this.pending || this.saving) return;
    const { draft } = this.currentAnalysis();
    const selected =
      draft?.experiences.filter((e) => e.selected && !e.saved) || [];
    if (!selected.length) return;
    this.saving = true;
    this.message("");
    this.renderReview();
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
      this.notify("已保存选中经验，将在新局生效");
      this.reportCompression(result);
    } catch (e) {
      this.message(e.message);
    } finally {
      this.saving = false;
      this.renderReview();
    }
  }
  async analyzeActors(actors) {
    const r = this.selected();
    if (!r || this.pending || this.saving || r.mode === "demo") return;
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
          this.runningActor =
            progress.status === "running" ? progress.actor : null;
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
              ? `正在复盘 ${progress.actor + 1} 号 · ${progress.done}/${progress.total} 已处理`
              : `已处理 ${progress.done}/${progress.total} 位${progress.error ? " · 失败人物可单独重试" : ""}`;
          this.renderReview();
        },
      });
      $("review-progress").textContent =
        `完成 ${result.completed.length} 位，失败 ${result.failed.length} 位。切换人物查看并审核建议。`;
    } catch (e) {
      this.message(e.message);
      $("review-progress").hidden = true;
    } finally {
      this.pending = false;
      this.runningActor = null;
      this.renderReview();
    }
  }
  async openArchive() {
    const r = this.selected();
    if (!r) return;
    await this.loadDetail();
    const detail = this.details.get(r.id);
    if (!detail) return;
    $("archive-title").textContent =
      `${r.players.length}人局 · ${r.winner === "good" ? "正义" : "邪恶"}获胜`;
    $("archive-content").innerHTML =
      `<p>${escape(r.reason)}</p><div class="archive-roster">${r.players.map((p) => `<span>${p.id + 1}号 ${escape(p.name)} · ${ROLES[p.role].name}</span>`).join("")}</div><h3>任务结果</h3><p>${detail.quests.map((q) => `任务${q.number}：${q.success ? "成功" : "失败"}（${q.fails}张失败票）`).join(" · ") || "未执行任务。"}</p><details class="archive-raw"><summary>查看完整原始数据（含私密记录与请求日志）</summary><pre>${escape(JSON.stringify(detail, null, 2))}</pre></details><h3>事件记录</h3><div class="archive-event-list">${detail.events.map((e) => `<article><span>任务 ${e.quest} · 提案 ${e.proposal}${e.audience ? " · 私密" : ""}</span><p>${escape(e.text)}</p></article>`).join("")}</div>`;
    if (!$("archive-dialog").open) $("archive-dialog").showModal();
    $("archive-content").scrollTop = 0;
  }
  renderExperiences() {
    const counts = Object.fromEntries(
      Object.keys(pools).map((pool) => [
        pool,
        this.experiences.filter((r) => r.data.pool === pool).length,
      ]),
    );
    const list = this.experiences
      .filter(
        (r) => this.activePool === "all" || r.data.pool === this.activePool,
      )
      .slice()
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    $("experience-count").textContent = `共 ${this.experiences.length} 条`;
    $("pool-tabs").innerHTML = Object.entries({ all: "全部", ...pools })
      .map(
        ([pool, name]) =>
          `<button data-pool="${pool}" aria-pressed="${pool === this.activePool}">${name}<span>${pool === "all" ? this.experiences.length : counts[pool]}</span></button>`,
      )
      .join("");
    $("compression-retry").hidden = !Object.values(counts).some((n) => n > 10);
    $("experience-list").innerHTML =
      list
        .map(
          (r, i) =>
            `<button class="experience-preview" data-experience="${escape(r.id)}" aria-pressed="${r.id === this.activeExperienceId}"><span>${escape(pools[r.data.pool])}${this.experienceDrafts.get(r.id)?.dirty ? " · 未保存修改" : ""}</span><p>${escape(r.data.text)}</p><small>查看与编辑 →</small></button>`,
        )
        .join("") ||
      '<div class="workspace-empty"><span aria-hidden="true">▤</span><h3>此身份还没有经验</h3><p>从复盘审核保存，或手动新增一条。</p></div>';
    if (
      this.activeExperienceId &&
      this.activeExperienceId !== NEW_EXPERIENCE &&
      !this.experiences.some((r) => r.id === this.activeExperienceId)
    )
      this.activeExperienceId = null;
    this.renderExperienceEditor();
  }
  selectExperience(id) {
    if (this.saving) return;
    if (id === NEW_EXPERIENCE && !this.experienceDrafts.has(id))
      this.experienceDrafts.set(id, {
        id: crypto.randomUUID(),
        pool: this.activePool === "all" ? "general" : this.activePool,
        text: "",
      });
    const record = this.experiences.find((r) => r.id === id);
    if (id !== NEW_EXPERIENCE && !record) return;
    if (record && !this.experienceDrafts.has(id))
      this.experienceDrafts.set(id, {
        pool: record.data.pool,
        text: record.data.text,
        revision: record.revision,
      });
    this.activeExperienceId = id;
    this.renderExperiences();
  }
  renderExperienceEditor() {
    this.updateBusy();
    const id = this.activeExperienceId,
      draft = this.experienceDrafts.get(id);
    $("experience-layout").dataset.editing = String(!!draft);
    $("experience-editor-empty").hidden = !!draft;
    $("experience-form").hidden = !draft;
    if (!draft) return;
    $("experience-editor-title").textContent =
      id === NEW_EXPERIENCE ? "新增经验" : "编辑经验";
    $("experience-pool").value = draft.pool;
    $("experience-text").value = draft.text;
    $("experience-delete").hidden = id === NEW_EXPERIENCE;
    $("experience-reload").hidden = id === NEW_EXPERIENCE;
    $("experience-delete").disabled = this.saving || this.pending;
    $("add-experience").disabled = this.saving || this.pending;
    $("add-experience").textContent = this.saving
      ? "正在保存…"
      : id === NEW_EXPERIENCE
        ? "保存经验"
        : "保存修改";
    this.updateExperienceHint();
  }
  updateExperienceDraft() {
    const draft = this.experienceDrafts.get(this.activeExperienceId);
    if (!draft) return;
    draft.pool = $("experience-pool").value;
    draft.text = $("experience-text").value;
    draft.dirty = true;
    this.updateExperienceHint();
  }
  updateExperienceHint() {
    const draft = this.experienceDrafts.get(this.activeExperienceId);
    $("experience-length").textContent = `${draft?.text.length || 0} / 800 字`;
    $("experience-editor-state").textContent = draft?.dirty
      ? "未保存修改"
      : "保存后用于未来新局";
  }
  async saveExperience(event) {
    event.preventDefault();
    if (this.saving || this.pending) return;
    const id = this.activeExperienceId,
      draft = this.experienceDrafts.get(id);
    if (!draft) return;
    this.saving = true;
    this.message("");
    this.renderExperienceEditor();
    try {
      const result = await memoryRequest(
        id === NEW_EXPERIENCE
          ? "experiences"
          : `experiences/${encodeURIComponent(id)}`,
        {
          method: id === NEW_EXPERIENCE ? "POST" : "PATCH",
          body: {
            id: draft.id,
            pool: draft.pool,
            text: draft.text,
            revision: draft.revision,
            compressionConfig: this.compressionConfig(),
          },
        },
      );
      this.experienceDrafts.delete(id);
      this.activeExperienceId = id === NEW_EXPERIENCE ? result.id : id;
      this.activePool = draft.pool;
      await this.load();
      const record = this.experiences.find(
        (r) => r.id === this.activeExperienceId,
      );
      if (record)
        this.experienceDrafts.set(record.id, {
          pool: record.data.pool,
          text: record.data.text,
          revision: record.revision,
        });
      this.notify("正式经验已保存，将在新局生效");
      this.reportCompression(result);
    } catch (e) {
      this.message(e.message);
    } finally {
      this.saving = false;
      this.renderExperiences();
      this.renderReview();
    }
  }
  async deleteExperience() {
    if (this.saving || this.pending) return;
    const id = this.activeExperienceId,
      record = this.experiences.find((r) => r.id === id);
    if (!record) return;
    this.saving = true;
    this.renderExperienceEditor();
    try {
      await memoryRequest(`experiences/${encodeURIComponent(id)}`, {
        method: "DELETE",
        body: {
          revision: this.experienceDrafts.get(id)?.revision || record.revision,
        },
      });
      this.experienceDrafts.delete(id);
      this.activeExperienceId = null;
      await this.load();
      this.notify("经验已删除，将在新局生效");
    } catch (e) {
      this.message(e.message);
    } finally {
      this.saving = false;
      this.renderExperiences();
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
