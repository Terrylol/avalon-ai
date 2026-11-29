import { PLAYER_COUNTS } from "./engine.js";
import { resolveConfig } from "./controller.js";
export const AUTOMATION_KEY = "avalon-ai.automation.v1";
export const retryDelay = (attempt) =>
  Math.min(60000, 2000 * 2 ** Math.min(attempt - 1, 5));
export class AutomationRunner {
  constructor(
    controller,
    {
      request,
      storage = globalThis.localStorage,
      onChange = () => {},
      wait,
    } = {},
  ) {
    Object.assign(this, {
      controller,
      request,
      storage,
      onChange,
      running: false,
      busy: false,
      session: null,
      retries: 0,
      message: "",
      warning: "",
      wake: null,
    });
    this.wait =
      wait ||
      ((ms) =>
        new Promise((resolve) => {
          const timer = setTimeout(() => {
            this.wake = null;
            resolve();
          }, ms);
          this.wake = () => {
            clearTimeout(timer);
            this.wake = null;
            resolve();
          };
        }));
    try {
      const s = JSON.parse(storage.getItem(AUTOMATION_KEY) || "null");
      if (
        s?.version === 1 &&
        Number.isInteger(s.completed) &&
        s.completed >= 0 &&
        Number.isInteger(s.target) &&
        s.target >= 0 &&
        ["game", "archive", "review", "save", "finish"].includes(s.stage) &&
        Number.isInteger(s.actor) &&
        s.actor >= 0 &&
        s.actor <= 7
      )
        this.session = {
          ...s,
          playerCount: s.playerCount || controller.game?.players.length || 5,
        };
    } catch {
      this.message = "连续运行进度无法读取，请重新设置。";
    }
  }
  emit() {
    this.onChange(this);
  }
  checkpoint() {
    this.storage.setItem(AUTOMATION_KEY, JSON.stringify(this.session));
    this.emit();
  }
  get resumable() {
    return (
      !!this.session &&
      (!this.session.target || this.session.completed < this.session.target)
    );
  }
  start(
    target = 10,
    {
      resume = false,
      playerCount = this.controller.game?.players.length || 5,
    } = {},
  ) {
    if (this.busy || this.controller.readOnly || this.controller.busy) return;
    if (!Number.isSafeInteger(target) || target < 0)
      throw new Error("请输入正整数局数，或选择不限。");
    if (!PLAYER_COUNTS.includes(playerCount))
      throw new Error("请选择5、6或7人模式。");
    this.controller.pause();
    if (!resume || !this.resumable) {
      this.session = {
        playerCount:
          this.controller.game?.mode === "live" &&
          this.controller.game.phase !== "ended"
            ? this.controller.game.players.length
            : playerCount,
        version: 1,
        target,
        completed: 0,
        currentId: null,
        stage: "game",
        actor: 0,
      };
    }
    this.checkpoint();
    this.running = true;
    this.busy = true;
    this.retries = 0;
    this.warning = "";
    this.emit();
    this.promise = this.loop();
    return this.promise;
  }
  stop() {
    this.running = false;
    this.wake?.();
    this.message = this.busy ? "正在完成当前请求，随后停止" : "已停止，可恢复";
    this.emit();
  }
  async advance() {
    const s = this.session,
      c = this.controller;
    if (!s.currentId) {
      if (
        s.completed === 0 &&
        c.game?.mode === "live" &&
        c.game.phase !== "ended"
      ) {
        s.currentId = c.game.id;
        s.stage = "game";
        s.actor = 0;
        this.checkpoint();
        return;
      }
      this.message = "读取经验，准备下一局";
      this.emit();
      const snapshot = await this.request("snapshot");
      if (!this.running) return;
      c.start("live", snapshot.experiences, s.playerCount);
      s.currentId = c.game.id;
      s.stage = "game";
      s.actor = 0;
      this.checkpoint();
      if (c.error) throw new Error(c.error);
      return;
    }
    if (c.game?.id !== s.currentId)
      throw new Error("当前对局与连续运行进度不一致，请停止后重新开始一组。");
    if (c.game.phase !== "ended") {
      this.message = "自动推进对局";
      this.emit();
      c.save();
      await c.step({ attempts: 1 });
      if (c.error) throw new Error(c.error);
      return;
    }
    if (s.stage === "game") s.stage = "archive";
    if (s.stage === "archive") {
      this.message = "终局归档到本机";
      this.emit();
      await this.request("reviews", { method: "POST", body: { game: c.game } });
      s.stage = "review";
      s.actor = 0;
      this.checkpoint();
      return;
    }
    const base = `reviews/${encodeURIComponent(s.currentId)}`;
    if (s.stage === "review") {
      this.message = `自动复盘 ${s.actor + 1} 号`;
      this.emit();
      await this.request(`${base}/auto-review`, {
        method: "POST",
        body: { actor: s.actor, config: resolveConfig(c.config, s.actor) },
      });
      s.stage = "save";
      this.checkpoint();
      return;
    }
    if (s.stage === "save") {
      this.message = `保存 ${s.actor + 1} 号经验`;
      this.emit();
      await this.request(`${base}/auto-save`, {
        method: "POST",
        body: { actor: s.actor },
      });
      s.actor++;
      s.stage = s.actor === c.game.players.length ? "finish" : "review";
      this.checkpoint();
      return;
    }
    if (s.stage === "finish") {
      this.message = "整理经验，完成本局";
      this.emit();
      const { baseUrl, apiKey, model, jsonMode } = c.config;
      const result = await this.request(`${base}/auto-finish`, {
        method: "POST",
        body: { compressionConfig: { baseUrl, apiKey, model, jsonMode } },
      });
      this.warning = (result.compression || [])
        .filter((r) => r.status === "failed")
        .map((r) => r.error)
        .join("；");
      s.completed++;
      s.currentId = null;
      s.stage = "game";
      s.actor = 0;
      this.checkpoint();
    }
  }
  async loop() {
    try {
      while (this.running) {
        try {
          this.checkpoint();
          if (
            this.session.target &&
            this.session.completed >= this.session.target
          ) {
            this.message = "目标局数已完成，复盘与经验已保存";
            this.running = false;
            break;
          }
          await this.advance();
          this.retries = 0;
          if (this.running) await this.wait(this.controller.delay);
        } catch (error) {
          this.retries++;
          const delay = retryDelay(this.retries);
          this.message = `${error.message} · 连续失败 ${this.retries} 次，${delay / 1000} 秒后重试`;
          this.emit();
          if (this.running) await this.wait(delay);
        }
      }
    } finally {
      this.running = false;
      this.busy = false;
      this.wake?.();
      if (!this.session.target || this.session.completed < this.session.target)
        this.message = "已停止，进度保留，点击恢复可继续";
      this.emit();
    }
  }
}
