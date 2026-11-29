import {
  ROLES,
  questSizes,
  PERSONAS,
  PHASES,
  nextActor,
  seatName,
  visibleEvents,
  privateKnowledge,
  restoreGame,
} from "./engine.js";
import {
  GameController,
  requestModel,
  resolveConfig,
  SAVE_KEY,
} from "./controller.js";
import { KnowledgeUI, memoryRequest } from "./knowledge-ui.js";
import { AutomationRunner } from "./automation.js";

const $ = (id) => document.getElementById(id);
const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const colors = [
  "#5f8298",
  "#7b8c70",
  "#9a7890",
  "#a18b69",
  "#6b8a97",
  "#887eaa",
  "#a47c7c",
];
const idleNames = PERSONAS.map((p) => p[0]);
let view = "public";
let selectedPlayer = null;
let startAfterConfig = false;
let feedSignature = "";
let toastTimer;
let launching = false;
const controller = new GameController({ onChange: () => render() });
let nextPlayerCount = controller.game?.players.length || 5;
let shownCount = null;
const knowledge = new KnowledgeUI(controller, toast);
const runner = new AutomationRunner(controller, {
  request: memoryRequest,
  onChange: () => render(),
});
const canReadPrivate = (id) => view === "god" || view === id;
const canReadRole = (id) =>
  canReadPrivate(id) || controller.game?.phase === "ended";
function toast(message) {
  $("toast").textContent = message;
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    $("toast").hidden = true;
  }, 4000);
}
function render() {
  const { game, busy, auto, error } = controller;
  $("session-notice").hidden = !controller.readOnly;
  $("settings").disabled = controller.readOnly;
  const count = game?.players.length || nextPlayerCount;
  $("player-count").value = String(nextPlayerCount);
  $("player-count").disabled =
    runner.busy || busy || auto || controller.readOnly;
  $("mode-label").textContent = `${count}人局 · 全 AI 观战`;
  document.querySelector(".table-scene").dataset.count = count;
  if (shownCount !== count) {
    if (typeof view === "number" && view >= count) view = "public";
    $("view").innerHTML =
      '<option value="public">公开视角</option><option value="god">上帝视角 · 全部秘密</option>' +
      idleNames
        .slice(0, count)
        .map(
          (name, id) =>
            `<option value="${id}">${id + 1}号 · ${esc(name)}</option>`,
        )
        .join("");
    $("view").value = String(view);
    shownCount = count;
  }
  const actor = game ? nextActor(game) : null;
  $("error").hidden = !error;
  $("error").textContent = error ? `${error} 调整配置后可点击“重试本步”。` : "";
  $("view-notice").hidden = view === "public";
  $("view-notice").textContent =
    view === "god"
      ? "上帝视角已开启 · 展示全员身份、私密事件与请求记录"
      : `${view + 1}号私密视角 · 仅展示这个角色实际收到的信息`;
  $("quest-track").innerHTML = questSizes(game || { playerCount: count })
    .map((size, i) => {
      const quest = game?.quests[i];
      const status = quest
        ? quest.success
          ? "success"
          : "fail"
        : game?.quest === i + 1
          ? "active"
          : "";
      return `<div class="quest-item ${status}" title="第${i + 1}项任务，需要${size}人${quest ? `，${quest.success ? "成功" : "失败"}` : ""}"><div class="quest-circle">${quest ? (quest.success ? "✓" : "×") : i + 1}</div><div class="quest-label">${size} 人任务${count === 7 && i === 3 ? " · 双败" : ""}</div></div>`;
    })
    .join("");
  const players =
    game?.players ||
    idleNames.slice(0, count).map((name, id) => ({ id, name, role: null }));
  $("seats").innerHTML = players
    .map((p) => {
      const role = p.role && canReadRole(p.id) ? ROLES[p.role] : null;
      const model =
        game?.mode === "demo"
          ? "模拟模型"
          : resolveConfig(controller.config, p.id).model;
      const angle = ((-90 + (p.id * 360) / count) * Math.PI) / 180;
      const position = `left:${50 + 37 * Math.cos(angle)}%;top:${50 + 35 * Math.sin(angle)}%;`;
      return `<button class="seat ${busy && actor === p.id ? "active" : ""} ${game?.team.includes(p.id) ? "on-team" : ""}" data-seat="${p.id}" aria-label="查看${p.id + 1}号${esc(p.name)}详情" style="${position}--seat-color:${colors[p.id]}"><div class="crest">${esc(p.name[0])}</div>${game?.team.includes(p.id) ? '<span class="team-mark">任务</span>' : ""}<div class="seat-name"><small>${p.id + 1}号</small>${esc(p.name)}${game?.leader === p.id ? '<span class="leader-mark" title="本轮队长">♛</span>' : ""}</div><span class="role-tag ${role?.side || ""}">${role ? esc(role.name) : game ? "身份未公开" : "等待入席"}</span><span class="seat-model" title="${esc(model || "未配置模型")}">${esc(model || "未配置模型")}</span></button>`;
    })
    .join("");
  let table;
  if (!game)
    table =
      '<span class="seal">✧</span><h2>静候开席</h2><p>选择人数，配置模型<br>让推理在圆桌上展开</p>';
  else if (game.phase === "ended")
    table = `<span class="seal">${game.winner === "good" ? "✧" : "✦"}</span><h2 class="result-${game.winner}">${game.winner === "good" ? "正义" : "邪恶"}获胜</h2><p>${esc(game.reason)}</p>`;
  else
    table = `<span class="seal">${["assassination", "assassinationDiscussion"].includes(game.phase) ? "†" : "✧"}</span><p class="eyebrow">${game.phase.startsWith("assassination") ? "最终阶段" : `第 ${game.quest} 项任务 · 提案 ${game.proposal}`}</p><h2>${PHASES[game.phase]}</h2><p>${actor === null ? "" : `${actor + 1}号 ${esc(game.players[actor].name)}${busy ? "正在思考" : "等待行动"}`}</p>${game.team.length && !game.phase.startsWith("assassination") ? `<div class="team-chips" aria-label="当前队伍">${game.team.map((id) => `<span>${id + 1}</span>`).join("")}</div>` : ""}`;
  $("table-content").innerHTML = table;
  $("rejections").innerHTML =
    `<span>连续拒队</span>${Array.from({ length: 5 }, (_, i) => `<i class="reject-tick ${i < (game?.rejected || 0) ? "on" : ""}"></i>`).join("")}`;
  renderFeed();
  $("activity").classList.toggle("busy", busy);
  $("activity").textContent = busy
    ? `${seatName(game, actor)}正在${PHASES[game.phase]}${auto || runner.running ? "" : " · 完成后暂停"}`
    : game?.mode === "demo"
      ? "规则演示 · 使用模拟决策，无模型调用"
      : auto
        ? "即将继续下一步…"
        : "逐个发言 · 秘密投票收齐后公开";
  $("status-light").classList.toggle("on", auto || busy);
  $("status-title").textContent = !game
    ? "圆桌尚未开席"
    : game.phase === "ended"
      ? "本局已结束"
      : error
        ? "行动暂停"
        : busy
          ? auto
            ? "对局进行中"
            : "正在完成当前请求"
          : auto
            ? "自动推进中"
            : "对局已暂停";
  $("status-subtitle").textContent = !game
    ? "配置模型，或先看一局规则演示"
    : `${game.mode === "demo" ? "规则演示" : "真实模型"} · ${game.revision} 次行动已提交${busy ? "" : " · 进度已保留"}`;
  $("play").textContent = !game
    ? "开始 AI 对局"
    : game.phase === "ended"
      ? "再开一局"
      : auto
        ? "暂停"
        : error
          ? "重试本步"
          : "自动继续";
  $("play").disabled = controller.readOnly || (busy && !auto);
  $("step").disabled =
    controller.readOnly || !game || busy || auto || game.phase === "ended";
  $("demo").disabled = controller.readOnly || busy;
  $("new").hidden = !game;
  $("new").disabled = controller.readOnly || busy;
  $("connection").textContent =
    game?.mode === "demo" ? "规则演示" : controller.config.model || "本机运行";
  $("save-status").textContent = controller.config.remember
    ? "配置与进度保存在此浏览器"
    : "进度保存在此浏览器";
  if ($("player-dialog").open && selectedPlayer !== null)
    renderPlayer(selectedPlayer);
  if (!runner.busy) knowledge.sync(game);
  $("automation-status").textContent =
    `${runner.session ? `已完成 ${runner.session.completed}/${runner.session.target || "不限"} 局 · ` : ""}${runner.message || (runner.resumable ? "有未完成进度，可恢复" : "自动游戏、复盘、积累经验与下一局")}${runner.warning ? ` · 压缩未完成：${runner.warning}` : ""}`;
  $("automation-open").textContent = runner.busy ? "运行中" : "全自动";
  $("automation-stop").hidden = !runner.busy;
  $("automation-stop").disabled = !runner.running;
  $("automation-resume").hidden = !runner.resumable;
  $("automation-resume").disabled = runner.busy || controller.readOnly || busy;
  $("automation-start").disabled = runner.busy || controller.readOnly || busy;
  if (runner.busy) {
    $("status-title").textContent = runner.running
      ? "全自动运行中"
      : "正在停止全自动";
    $("status-light").classList.add("on");
    $("play").textContent = "全自动运行中";
    $("step").disabled = true;
    $("play").disabled = true;
    $("new").disabled = true;
    $("demo").disabled = true;
  }

  if (launching) {
    $("play").disabled = true;
    $("new").disabled = true;
    $("demo").disabled = true;
  }
}
function renderFeed() {
  const game = controller.game;
  const events = game ? visibleEvents(game, view) : [];
  const signature = `${game?.id}:${view}:${events.map((e) => e.id).join(",")}`;
  if (signature === feedSignature) return;
  feedSignature = signature;
  const feed = $("feed");
  const atBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 90;
  $("event-count").textContent = events.length
    ? `${events.length} 条记录`
    : "等待开局";
  feed.innerHTML = events.length
    ? events
        .map((e) => {
          const speaker =
            e.actor === undefined ? "圆桌纪事" : seatName(game, e.actor);
          const type = e.kind === "speech" ? "speech" : "system";
          return `<article class="feed-event ${type} ${e.kind || ""}"><div class="event-meta"><strong>${esc(speaker)}</strong><span>任务 ${e.quest} · 提案 ${e.proposal}</span>${e.audience ? '<span class="private-label">私密</span>' : ""}</div><div class="event-body">${esc(e.text)}</div>${e.kind === "vote" ? `<div class="event-votes">${e.votes.map((v) => `<span class="vote-chip ${v.approve ? "" : "no"}">${v.actor + 1}号 ${v.approve ? "赞成" : "反对"}</span>`).join("")}</div>` : ""}</article>`;
        })
        .join("")
    : '<div class="feed-empty"><span class="empty-symbol" aria-hidden="true">☷</span><h3>讨论即将开始</h3><p>发言、组队和投票会按时间记录于此。<br>可以先体验一局规则演示。</p><button class="button subtle" data-demo-start>体验规则演示 <span aria-hidden="true">↗</span></button></div>';
  if (atBottom || events.length < 4) feed.scrollTop = feed.scrollHeight;
}
function renderPlayer(id) {
  const game = controller.game;
  const player = game?.players[id];
  $("player-title").textContent =
    `${id + 1}号 · ${player?.name || idleNames[id]}`;
  if (!player) {
    $("player-content").innerHTML =
      '<p class="muted">开局后，这位骑士会拥有独立的身份、对话和私密笔记。</p>';
    return;
  }
  const role = canReadRole(id) ? ROLES[player.role] : null;
  let content = `<div class="detail-block"><h3>身份与性格</h3><p>${role ? `${esc(role.name)} · ${role.side === "good" ? "正义" : "邪恶"}阵营` : "身份未公开"}</p><p class="muted">${esc(player.persona)}</p></div>`;
  if (!canReadPrivate(id)) {
    content +=
      '<div class="private-lock">当前视角无法查看此人的私密记忆。<br>切换到该角色视角或上帝视角后可查看。</div>';
  } else {
    content += `<div class="detail-block"><h3>开局掌握的信息</h3><p>${esc(privateKnowledge(game, id))}</p></div><div class="detail-block"><h3>给自己的笔记</h3><p>${esc(player.notes || "尚未留下笔记。")}</p></div>`;
    content += `<div class="detail-block"><h3>本局固定的跨局经验 · ${(player.experiences || []).length} 条</h3>${(player.experiences || []).map((e) => `<p>${esc(e.text)}<br><span class="muted small">${esc(e.id)} · v${e.revision}${e.context ? ` · ${esc(e.context)}` : ""}</span></p>`).join("") || '<p class="muted">本局未加载跨局经验。</p>'}</div>`;
    content += `<div class="detail-block"><h3>个人对话 · ${player.memory.length / 2} 轮</h3><details><summary>展开已提交的任务与回答</summary>${player.memory.map((m) => `<div class="memory-pair"><strong>${m.role === "user" ? "收到的任务与事件" : "自己的回答"}</strong>${esc(m.content)}</div>`).join("") || '<p class="muted">尚未行动。</p>'}</details></div>`;
    const logs = game.logs
      .filter((log) => log.actor === id)
      .slice()
      .reverse();
    content += `<div class="detail-block"><h3>请求记录 · ${logs.length} 次</h3>${logs.map((log) => `<details><summary>任务 ${log.quest} · ${PHASES[log.phase]} · 第 ${log.attempt} 次 · ${{ success: "成功", pending: "请求中", failed: "失败", interrupted: "已中断" }[log.status]} · ${(log.ms / 1000).toFixed(1)} 秒</summary><p class="muted small">${esc(log.model)} · ${esc(log.at)}${log.usage ? ` · 输入 ${log.usage.prompt_tokens ?? "—"} / 输出 ${log.usage.completion_tokens ?? "—"} tokens` : ""}</p>${log.error ? `<p>${esc(log.error)}</p>` : ""}<h3>请求消息</h3><pre>${esc(JSON.stringify(log.messages, null, 2))}</pre><h3>原始响应</h3><pre>${esc(log.response || "尚无响应")}</pre></details>`).join("") || '<p class="muted">尚无请求。</p>'}</div>`;
  }
  $("player-content").innerHTML = content;
}
function openConfig(start = false) {
  startAfterConfig = start;
  const config = controller.config;
  $("base-url").value = config.baseUrl;
  $("api-key").value = config.apiKey;
  $("model").value = config.model;
  $("remember").checked = config.remember;
  $("json-mode").checked = config.jsonMode;
  $("seat-configs").innerHTML = idleNames
    .map((name, id) => {
      const c = config.seats[id] || {};
      return `<div class="seat-config"><h3>${id + 1}号 · ${name}</h3><div class="field"><label for="seat-${id}-model">模型名</label><input id="seat-${id}-model" value="${esc(c.model)}" placeholder="沿用全局模型"></div><div class="field"><label for="seat-${id}-url">接口地址</label><input type="url" id="seat-${id}-url" value="${esc(c.baseUrl)}" placeholder="沿用全局接口"></div><div class="field"><label for="seat-${id}-key">API Key</label><input type="password" autocomplete="off" id="seat-${id}-key" value="${esc(c.apiKey)}" placeholder="沿用全局 Key"></div></div>`;
    })
    .join("");
  $("save-config").textContent = start ? "保存并开局" : "保存配置";
  $("test-result").textContent = "";
  $("test-result").dataset.state = "idle";
  $("config-dialog").showModal();
}
function readConfig() {
  return {
    baseUrl: $("base-url").value.trim(),
    apiKey: $("api-key").value.trim(),
    model: $("model").value.trim(),
    remember: $("remember").checked,
    jsonMode: $("json-mode").checked,
    seats: idleNames.map((_, id) => ({
      baseUrl: $(`seat-${id}-url`).value.trim(),
      apiKey: $(`seat-${id}-key`).value.trim(),
      model: $(`seat-${id}-model`).value.trim(),
    })),
  };
}
function startNew(mode) {
  if (runner.busy || controller.readOnly || controller.busy) return;
  if (
    controller.game &&
    controller.game.phase !== "ended" &&
    !confirm("开始新局会替换此浏览器中的当前进度。继续吗？")
  )
    return;
  if (mode === "live") {
    const ready = idleNames.slice(0, nextPlayerCount).every((_, id) => {
      const c = resolveConfig(controller.config, id);
      return c.baseUrl && c.apiKey && c.model;
    });
    if (!ready) {
      openConfig(true);
      return;
    }
  }
  launch(mode);
}
async function launch(mode) {
  if (launching || controller.readOnly) return;
  launching = true;
  render();
  try {
    const experiences = mode === "live" ? await knowledge.snapshot() : [];
    view = "public";
    $("view").value = "public";
    controller.start(mode, experiences, nextPlayerCount);
    if (!controller.error) controller.play();
  } catch (error) {
    toast(`无法读取经验库，新局尚未开始：${error.message}`);
  } finally {
    launching = false;
    render();
  }
}
$("automation-open").addEventListener("click", () => {
  $("automation-dialog").showModal();
  render();
});
$("automation-stop").addEventListener("click", () => runner.stop());
$("automation-infinite").addEventListener("change", () => {
  $("automation-count").disabled = $("automation-infinite").checked;
});
function beginAutomation(resume = false) {
  try {
    const target = $("automation-infinite").checked
      ? 0
      : Number($("automation-count").value);
    if (
      !resume &&
      (!Number.isSafeInteger(target) ||
        target < 0 ||
        (!$("automation-infinite").checked && target === 0))
    )
      throw new Error("请输入至少1局的整数，或勾选不限局数。");
    runner.start(target, { resume, playerCount: nextPlayerCount });
    $("automation-dialog").close();
  } catch (error) {
    toast(error.message);
  }
}
$("automation-start").addEventListener("click", () => beginAutomation());
$("automation-resume").addEventListener("click", () => beginAutomation(true));
const rate = (n) => (n === null ? "—" : `${(n * 100).toFixed(1)}%`);
function statTable(rows) {
  return `<div class="stats-scroll"><table class="stats-table"><thead><tr><th>身份 / 人物</th><th>局数</th><th>胜</th><th>负</th><th>胜率</th></tr></thead><tbody>${rows.map(([label, r]) => `<tr><th>${esc(label)}</th><td>${r.games}</td><td>${r.wins}</td><td>${r.losses}</td><td><span class="win-rate"><i style="--rate:${Math.round((r.winRate || 0) * 100)}%"></i>${rate(r.winRate)}</span></td></tr>`).join("")}</tbody></table></div>`;
}
async function loadStatistics() {
  $("statistics-content").textContent = "正在读取本机档案…";
  try {
    const selected = $("statistics-mode").value;
    const s = await memoryRequest(
      selected === "all" ? "statistics" : `statistics/${selected}`,
    );
    $("statistics-content").innerHTML =
      `<div class="stat-overview"><article><span>已归档对局</span><strong>${s.games}<small> 局</small></strong></article><article><span>正义胜率</span><strong>${rate(s.sides.good.winRate)}</strong></article><article><span>邪恶胜率</span><strong>${rate(s.sides.evil.winRate)}</strong></article></div><p class="muted small">任务成功 ${s.quests.success}/${s.quests.total}（${rate(s.quests.rate)}） · 刺杀命中 ${s.assassinations.hits}/${s.assassinations.total}（${rate(s.assassinations.rate)}）</p><h3>按身份</h3>${statTable(Object.entries(s.roles).map(([role, r]) => [ROLES[role].name, r]))}<h3>按人物 / 固定座位</h3>${statTable(s.seats.map((r) => [`${r.id + 1}号 ${r.name}`, r]))}<p class="muted small">人物性格固定；胜率同时受身份分配与座位模型配置影响。</p>${s.seats.map((p) => `<details><summary>${p.id + 1}号 ${esc(p.name)} · 按身份展开</summary>${statTable(Object.entries(p.roles).map(([role, r]) => [ROLES[role].name, r]))}</details>`).join("")}`;
  } catch (error) {
    $("statistics-content").textContent = error.message;
  }
}
$("statistics-open").addEventListener("click", () => {
  $("statistics-dialog").showModal();
  loadStatistics();
});
$("statistics-mode").addEventListener("change", () => loadStatistics());
$("player-count").addEventListener("change", (event) => {
  nextPlayerCount = Number(event.target.value);
  render();
});
$("statistics-refresh").addEventListener("click", () => loadStatistics());
$("settings").addEventListener("click", () => openConfig());
$("rules").addEventListener("click", () => $("rules-dialog").showModal());
document
  .querySelectorAll("[data-close]")
  .forEach((button) =>
    button.addEventListener("click", () => $(button.dataset.close).close()),
  );
document.querySelectorAll("dialog").forEach((dialog) =>
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) {
      const rect = dialog.getBoundingClientRect();
      if (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      )
        dialog.close();
    }
  }),
);
$("view").addEventListener("change", (event) => {
  view = ["public", "god"].includes(event.target.value)
    ? event.target.value
    : Number(event.target.value);
  render();
});
$("speed").addEventListener("change", (event) => {
  controller.delay = Number(event.target.value);
});
$("seats").addEventListener("click", (event) => {
  const seat = event.target.closest("[data-seat]");
  if (seat) {
    selectedPlayer = Number(seat.dataset.seat);
    renderPlayer(selectedPlayer);
    $("player-dialog").showModal();
  }
});
$("feed").addEventListener("click", (event) => {
  if (event.target.closest("[data-demo-start]")) startNew("demo");
});
$("step").addEventListener("click", () => controller.step());
$("play").addEventListener("click", () => {
  if (!controller.game || controller.game.phase === "ended") startNew("live");
  else if (controller.auto) controller.pause();
  else controller.play();
});
$("new").addEventListener("click", () => startNew("live"));
$("demo").addEventListener("click", () => startNew("demo"));
document.addEventListener("click", (event) => {
  const menu = $("more-actions");
  if (!menu.contains(event.target) || event.target.closest(".more-menu button"))
    menu.open = false;
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") $("more-actions").open = false;
});
$("config-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const config = readConfig();
  if (
    startAfterConfig &&
    !idleNames.slice(0, nextPlayerCount).every((_, id) => {
      const c = resolveConfig(config, id);
      return c.baseUrl && c.apiKey && c.model;
    })
  ) {
    $("test-result").textContent =
      "请为全局或每一个座位填写完整的地址、Key 和模型名。";
    return;
  }
  try {
    controller.setConfig(config);
    $("config-dialog").close();
    toast(
      config.remember ? "配置已保存到此浏览器" : "配置已应用，本次打开有效",
    );
    if (startAfterConfig) {
      launch("live");
    }
  } catch (error) {
    $("test-result").dataset.state = "error";
    $("test-result").textContent = `保存失败：${error.message}`;
  }
});
$("test-connection").addEventListener("click", async () => {
  const button = $("test-connection");
  button.disabled = true;
  $("test-result").textContent = "正在测试全局模型…";
  $("test-result").dataset.state = "loading";
  try {
    const started = Date.now();
    const result = await requestModel(readConfig(), [
      { role: "user", content: '这是连接测试。仅返回 JSON：{"ok":true}' },
    ]);
    const data = JSON.parse(
      result.content.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""),
    );
    if (data.ok !== true)
      throw new Error("连接可用，但返回内容不符合测试格式。");
    $("test-result").dataset.state = "success";
    $("test-result").textContent =
      `连接成功 · ${((Date.now() - started) / 1000).toFixed(1)} 秒 · 返回了有效 JSON`;
  } catch (error) {
    $("test-result").dataset.state = "error";
    $("test-result").textContent = `测试失败：${error.message}`;
  } finally {
    button.disabled = false;
  }
});
if (navigator.locks) {
  controller.readOnly = true;
  navigator.locks.request(
    "avalon-ai-owner",
    { ifAvailable: true },
    async (lock) => {
      controller.readOnly = !lock;
      render();
      if (lock) await new Promise(() => {});
    },
  );
}
window.addEventListener("storage", (event) => {
  if (controller.readOnly && event.key === SAVE_KEY && event.newValue) {
    try {
      controller.game = restoreGame(JSON.parse(event.newValue));
      render();
    } catch (error) {
      toast(error.message);
    }
  }
});
render();
