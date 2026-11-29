import {
  createGame,
  nextActor,
  actionId,
  applyAction,
  validateAction,
  parseResponse,
  restoreGame,
  PLAYER_COUNTS,
} from "./engine.js";
import { buildMessages, demoResponse } from "./prompts.js";

export const SAVE_KEY = "avalon-ai.game.v1";
export const CONFIG_KEY = "avalon-ai.config.v1";
export const defaultConfig = () => ({
  baseUrl: "",
  apiKey: "",
  model: "",
  jsonMode: true,
  remember: false,
  seats: Array.from({ length: 7 }, () => ({
    baseUrl: "",
    apiKey: "",
    model: "",
  })),
});
export function resolveConfig(config, actor) {
  const own = config.seats[actor] || {};
  return {
    baseUrl: own.baseUrl || config.baseUrl,
    apiKey: own.apiKey || config.apiKey,
    model: own.model || config.model,
    jsonMode: config.jsonMode,
  };
}
export async function requestModel(config, messages, signal) {
  if (!config.baseUrl || !config.apiKey || !config.model)
    throw new Error("请填写接口地址、API Key 和模型名，或使用演示模式。");
  const response = await fetch("/api/chat", {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/json", "X-Avalon-Local": "1" },
    body: JSON.stringify({ ...config, messages }),
  });
  const data = await response.json().catch(() => ({
    error: "本地服务没有返回有效 JSON，请检查服务是否仍在运行。",
  }));
  if (!response.ok)
    throw new Error(data.error || `接口返回 HTTP ${response.status}`);
  return data;
}
export class GameController {
  constructor({
    storage = globalThis.localStorage,
    request = requestModel,
    onChange = () => {},
  } = {}) {
    this.storage = storage;
    this.request = request;
    this.onChange = onChange;
    this.game = null;
    this.config = defaultConfig();
    this.busy = false;
    this.auto = false;
    this.error = "";
    this.delay = 1100;
    this.epoch = 0;
    this.timer = null;
    this.abort = null;
    this.readOnly = false;
    try {
      const config = JSON.parse(storage.getItem(CONFIG_KEY) || "null");
      if (config) this.config = { ...defaultConfig(), ...config };
      const saved = JSON.parse(storage.getItem(SAVE_KEY) || "null");
      if (saved) this.game = restoreGame(saved);
    } catch (error) {
      this.error = `恢复失败：${error.message}`;
    }
  }
  emit() {
    this.onChange(this);
  }
  save() {
    try {
      if (this.game) this.storage.setItem(SAVE_KEY, JSON.stringify(this.game));
    } catch {
      throw new Error(
        "浏览器存储已满或不可用。请释放存储空间。当前进度仍在内存中，已暂停。",
      );
    }
  }
  setConfig(config) {
    if (this.readOnly)
      throw new Error("另一标签正在管理此局，请在该标签操作。");
    if (
      !Array.isArray(config.seats) ||
      !PLAYER_COUNTS.includes(config.seats.length)
    )
      throw new Error("座位配置需要5至7项。");
    if (config.remember)
      this.storage.setItem(CONFIG_KEY, JSON.stringify(config));
    else this.storage.removeItem(CONFIG_KEY);
    this.config = structuredClone(config);
    this.emit();
  }
  start(mode, experiences = [], playerCount = 5) {
    if (this.readOnly) return;
    this.pause();
    this.epoch++;
    this.abort?.abort();
    this.busy = false;
    this.error = "";
    this.game = createGame({ mode, experiences, playerCount });
    try {
      this.save();
    } catch (error) {
      this.error = error.message;
    }
    this.emit();
  }
  pause() {
    this.auto = false;
    clearTimeout(this.timer);
    this.emit();
  }
  play() {
    if (this.readOnly || !this.game || this.game.phase === "ended" || this.busy)
      return;
    this.error = "";
    this.auto = true;
    this.emit();
    this.pump();
  }
  async pump() {
    if (!this.auto) return;
    await this.step();
    if (this.auto && this.game?.phase !== "ended")
      this.timer = setTimeout(() => this.pump(), this.delay);
    else {
      this.auto = false;
      this.emit();
    }
  }
  async step({ attempts = 2 } = {}) {
    if (this.readOnly || this.busy || !this.game || this.game.phase === "ended")
      return;
    this.busy = true;
    this.error = "";
    const epoch = this.epoch;
    const state = this.game;
    const actor = nextActor(state);
    const id = actionId(state);
    const config = resolveConfig(this.config, actor);
    const baseMessages = buildMessages(state, actor);
    this.abort = new AbortController();
    let correction = "";
    try {
      for (let attempt = 1; attempt <= attempts; attempt++) {
        const messages = structuredClone(baseMessages);
        if (correction)
          messages[messages.length - 1].content +=
            `\n\n上次请求未提交成功：${correction}。请按当前任务重新返回有效 JSON。`;
        const log = {
          id: crypto.randomUUID(),
          actionId: id,
          actor,
          phase: state.phase,
          quest: state.quest,
          attempt,
          at: new Date().toISOString(),
          status: "pending",
          model: state.mode === "demo" ? "模拟模型" : config.model,
          messages,
          response: "",
          error: "",
          usage: null,
          ms: 0,
        };
        this.game.logs.push(log);
        this.save();
        this.emit();
        const started = Date.now();
        try {
          let result;
          if (state.mode === "demo") {
            await new Promise((resolve) => setTimeout(resolve, 100));
            result = {
              content: JSON.stringify(demoResponse(state, actor)),
              usage: null,
            };
          } else
            result = await this.request(config, messages, this.abort.signal);
          if (epoch !== this.epoch) return;
          log.response = result.content;
          log.usage = result.usage;
          log.ms = Date.now() - started;
          const response = parseResponse(result.content);
          validateAction(state, actor, response);
          log.status = "success";
          this.game = applyAction(this.game, { id, actor, response, messages });
          this.save();
          return;
        } catch (error) {
          if (epoch !== this.epoch) return;
          // An accepted action can fail to persist; never ask the model to execute it again.
          if (this.game.revision !== state.revision) throw error;
          log.status = "failed";
          log.error = error.message;
          log.ms = Date.now() - started;
          correction = error.message;
          this.save();
          this.emit();
          if (attempt === attempts) throw error;
        }
      }
    } catch (error) {
      if (epoch === this.epoch) {
        this.error = error.message;
        this.auto = false;
      }
    } finally {
      if (epoch === this.epoch) {
        this.busy = false;
        this.emit();
      }
    }
  }
}
