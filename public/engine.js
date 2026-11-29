export const VERSION = 1;
export const PLAYER_COUNTS = [5, 6, 7];
export const QUEST_SIZES = {
  5: [2, 3, 2, 3, 3],
  6: [2, 3, 4, 3, 4],
  7: [2, 3, 3, 4, 4],
};
export const SIZES = QUEST_SIZES[5]; // 兼容旧调用，游戏逻辑使用 questSizes。
export const ROLE_SETS = {
  5: ["merlin", "percival", "loyal", "morgana", "assassin"],
  6: ["merlin", "percival", "loyal", "loyal", "morgana", "assassin"],
  7: ["merlin", "percival", "loyal", "loyal", "morgana", "assassin", "minion"],
};
export const questSizes = (state) =>
  QUEST_SIZES[state?.players?.length || state?.playerCount || 5];
export const failsRequired = (state, quest = state.quest) =>
  state.players.length === 7 && quest === 4 ? 2 : 1;
export function validRoster(players) {
  if (!Array.isArray(players) || !PLAYER_COUNTS.includes(players.length))
    return false;
  return (
    players.every((p, i) => p?.id === i) &&
    JSON.stringify(players.map((p) => p.role).sort()) ===
      JSON.stringify([...ROLE_SETS[players.length]].sort())
  );
}
export const ROLES = {
  merlin: {
    name: "梅林",
    side: "good",
    description: "知道全部邪恶角色，帮助任务成功，同时隐藏身份，避开刺杀。",
  },
  percival: {
    name: "派西维尔",
    side: "good",
    description: "看见梅林与莫甘娜，但不知道谁是谁。保护真正的梅林。",
  },
  loyal: {
    name: "忠臣",
    side: "good",
    description: "没有额外身份信息，根据讨论、票型和任务结果寻找队友。",
  },
  morgana: {
    name: "莫甘娜",
    side: "evil",
    description: "与其他邪恶者互认。在派西维尔眼中，你与梅林无法区分。",
  },
  assassin: {
    name: "刺客",
    side: "evil",
    description: "与其他邪恶者互认。三次任务成功后，你有一次指认梅林的机会。",
  },
  minion: {
    name: "爪牙",
    side: "evil",
    description:
      "普通邪恶角色，与其他邪恶者互认。你会被梅林看见，可通过任务失败票和伪装帮助邪恶阵营。",
  },
};
export const PHASES = {
  proposal: "队长提队",
  discussion: "圆桌讨论",
  vote: "组队投票",
  quest: "执行任务",
  assassinationDiscussion: "刺杀密议",
  assassination: "指认梅林",
  ended: "对局结束",
};
export const PERSONAS = [
  ["艾琳", "表达沉稳，喜欢先听清他人的理由，再明确表态。", "晨星"],
  ["罗温", "言简意赅，倾向直接点名并要求对方回应。", "橡枝"],
  ["赛拉", "善于交谈，习惯对比不同人的说法与承诺。", "月桂"],
  ["凯尔", "态度果断，愿意提出可验证的判断并承担改判。", "猎隼"],
  ["薇恩", "语气克制，会追问关键细节，避免泛泛附和。", "鸢尾"],
  ["莱恩", "表达谨慎，习惯梳理票型并指出推理缺口。", "银鹿"],
  ["诺拉", "注重前后行为的一致性，善于提出备选队伍。", "星羽"],
];
function shuffled(values, random) {
  const result = [...values];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}
function event(state, text, options = {}) {
  state.events.push({
    id: state.events.length + 1,
    quest: state.quest,
    proposal: state.proposal,
    phase: state.phase,
    text,
    audience: null,
    ...options,
  });
}
export function seatName(state, id) {
  return `${id + 1}号 ${state.players[id].name}`;
}
export function teamNames(state, team = state.team) {
  return team.map((id) => seatName(state, id)).join("、");
}
export function createGame({
  random = Math.random,
  mode = "live",
  experiences = [],
  playerCount = 5,
} = {}) {
  if (!PLAYER_COUNTS.includes(playerCount))
    throw new Error("支持5、6或7人对局。 ");
  const roles = shuffled(ROLE_SETS[playerCount], random);
  const state = {
    version: VERSION,
    playerCount,
    id: crypto.randomUUID(),
    mode,
    revision: 0,
    phase: "proposal",
    quest: 1,
    proposal: 1,
    rejected: 0,
    leader: Math.floor(random() * playerCount),
    team: [],
    cursor: 0,
    votes: [],
    cards: [],
    quests: [],
    winner: null,
    reason: "",
    target: null,
    players: PERSONAS.slice(0, playerCount).map(
      ([name, persona, emblem], id) => ({
        id,
        name,
        persona,
        emblem,
        role: roles[id],
        memory: [],
        notes: "",
        seen: 0,
      }),
    ),
    events: [],
    logs: [],
  };
  event(
    state,
    `${playerCount}位骑士入席。身份已秘密分配，第一项任务需要 2 人。`,
  );
  event(state, `${seatName(state, state.leader)}成为首任队长。`);
  for (const player of state.players) {
    const relevant = experiences.filter((e) =>
      ["general", player.role].includes(e.pool),
    );
    player.experiences = structuredClone([
      ...relevant.filter((e) => e.pool === player.role).slice(0, 10),
      ...relevant.filter((e) => e.pool === "general").slice(0, 10),
    ]);
  }
  return state;
}
export function visibleEvents(state, seat = "public") {
  return state.events.filter(
    (e) => seat === "god" || e.audience === null || e.audience.includes(seat),
  );
}
export function privateKnowledge(state, id) {
  const player = state.players[id];
  const role = ROLES[player.role];
  let known = "你不知道其他人的身份。";
  if (player.role === "merlin") {
    known = `你知道以下玩家属于邪恶阵营：${teamNames(
      state,
      state.players
        .filter((p) => ROLES[p.role].side === "evil")
        .map((p) => p.id),
    )}。你不知道他们的具体邪恶身份。`;
  } else if (player.role === "percival") {
    known = `你看见的梅林候选是：${teamNames(
      state,
      state.players
        .filter((p) => ["merlin", "morgana"].includes(p.role))
        .map((p) => p.id),
    )}。其中一人是梅林，一人是莫甘娜，你无法直接区分。`;
  } else if (role.side === "evil") {
    const mates = state.players.filter(
      (p) => p.id !== id && ROLES[p.role].side === "evil",
    );
    known = `你的邪恶队友是${mates.map((p) => `${seatName(state, p.id)}（${ROLES[p.role].name}）`).join("、")}。你不知道梅林是谁。`;
  }
  return `你是${seatName(state, id)}，身份为${role.name}，属于${role.side === "good" ? "正义" : "邪恶"}阵营。${role.description}\n${known}`;
}
export function nextActor(state) {
  if (state.phase === "proposal") return state.leader;
  if (state.phase === "discussion")
    return (state.leader + state.cursor) % state.players.length;
  if (state.phase === "vote") return state.cursor;
  if (state.phase === "quest")
    return [...state.team].sort((a, b) => a - b)[state.cursor];
  if (state.phase === "assassinationDiscussion") {
    return state.players.filter((p) => ROLES[p.role].side === "evil")[
      state.cursor
    ]?.id;
  }
  if (state.phase === "assassination")
    return state.players.find((p) => p.role === "assassin").id;
  return null;
}
export function actionId(state) {
  return `${state.id}:${state.revision}:${state.phase}:${nextActor(state)}`;
}
function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}
export function validateAction(state, actor, value) {
  requireThat(
    state.phase !== "ended" && actor === nextActor(state),
    "行动已过期，或当前未轮到这个座位。",
  );
  requireThat(
    value && typeof value === "object" && !Array.isArray(value),
    "回答必须是 JSON 对象。",
  );
  requireThat(
    typeof value.notes === "string" && value.notes.length <= 2400,
    "notes 必须是最多 2400 字符的私密笔记。",
  );
  const action = { notes: value.notes.trim() };
  if (
    ["proposal", "discussion", "assassinationDiscussion"].includes(state.phase)
  ) {
    requireThat(
      typeof value.speech === "string" &&
        value.speech.trim().length > 0 &&
        value.speech.length <= 2000,
      "speech 必须是非空文字，最多 2000 字符。",
    );
    action.speech = value.speech.trim();
  }
  if (state.phase === "proposal") {
    requireThat(
      Array.isArray(value.team) &&
        value.team.length === questSizes(state)[state.quest - 1],
      `本次任务需要 ${questSizes(state)[state.quest - 1]} 人。`,
    );
    requireThat(
      value.team.every(
        (n) => Number.isInteger(n) && n >= 1 && n <= state.players.length,
      ) && new Set(value.team).size === value.team.length,
      `队伍必须由不重复的 1–${state.players.length} 号座位组成。`,
    );
    action.team = value.team.map((n) => n - 1).sort((a, b) => a - b);
  }
  if (state.phase === "vote") {
    requireThat(
      typeof value.approve === "boolean",
      "approve 必须是 true 或 false。",
    );
    action.approve = value.approve;
  }
  if (state.phase === "quest") {
    requireThat(
      ["success", "fail"].includes(value.card),
      "card 必须是 success 或 fail。",
    );
    requireThat(
      ROLES[state.players[actor].role].side === "evil" ||
        value.card === "success",
      "正义角色只能提交 success。",
    );
    action.card = value.card;
  }
  if (state.phase === "assassination") {
    requireThat(
      Number.isInteger(value.target) &&
        value.target >= 1 &&
        value.target <= state.players.length,
      `target 必须是 1–${state.players.length} 号座位。`,
    );
    requireThat(
      ROLES[state.players[value.target - 1].role].side === "good",
      "刺杀目标必须是正义阵营的座位。",
    );
    action.target = value.target - 1;
  }
  return action;
}
function finish(state, side, reason) {
  state.phase = "ended";
  state.winner = side;
  state.reason = reason;
  event(state, `${side === "good" ? "正义" : "邪恶"}阵营获胜。${reason}`, {
    kind: "ending",
  });
}
function rotate(state) {
  state.leader = (state.leader + 1) % state.players.length;
  state.cursor = 0;
}
export function applyAction(state, { id, actor, response, messages = [] }) {
  requireThat(id === actionId(state), "行动请求已过期，不能重复提交。");
  const action = validateAction(state, actor, response);
  const next = structuredClone(state);
  const player = next.players[actor];
  const task = messages.findLast((m) => m.role === "user");
  if (task) player.memory.push(task);
  player.memory.push({ role: "assistant", content: JSON.stringify(response) });
  player.seen = state.events.length;
  if (action.notes) player.notes = action.notes;
  const name = seatName(next, actor);
  if (next.phase === "proposal") {
    next.team = action.team;
    next.votes = [];
    next.cards = [];
    next.cursor = 0;
    event(
      next,
      `${name}提议由${teamNames(next)}执行第 ${next.quest} 项任务。`,
      { kind: "proposal", actor, team: [...next.team] },
    );
    event(next, action.speech, { kind: "speech", actor });
    next.phase = "discussion";
  } else if (next.phase === "discussion") {
    event(next, action.speech, { kind: "speech", actor });
    if (++next.cursor === next.players.length) {
      next.phase = "vote";
      next.cursor = 0;
    }
  } else if (next.phase === "vote") {
    next.votes.push({ actor, approve: action.approve });
    if (++next.cursor === next.players.length) {
      const approvals = next.votes.filter((v) => v.approve).length;
      const details = next.votes
        .map((v) => `${v.actor + 1}号${v.approve ? "赞成" : "反对"}`)
        .join("，");
      event(
        next,
        `${details}。${approvals} 票赞成，队伍${approvals > next.players.length / 2 ? "通过" : "被否决"}。`,
        {
          kind: "vote",
          votes: [...next.votes],
          approved: approvals > next.players.length / 2,
        },
      );
      next.cursor = 0;
      if (approvals > next.players.length / 2) {
        next.phase = "quest";
        next.rejected = 0;
      } else {
        next.rejected++;
        next.proposal++;
        if (next.rejected === 5)
          finish(next, "evil", "同一任务连续五次组队被否决。");
        else {
          rotate(next);
          next.phase = "proposal";
          next.team = [];
        }
      }
    }
  } else if (next.phase === "quest") {
    next.cards.push({ actor, card: action.card });
    event(
      next,
      `你在第 ${next.quest} 项任务提交了${action.card === "success" ? "成功" : "失败"}票。`,
      { audience: [actor], kind: "private" },
    );
    if (++next.cursor === next.team.length) {
      const fails = next.cards.filter((c) => c.card === "fail").length;
      const success = fails < failsRequired(next);
      next.quests.push({
        number: next.quest,
        team: [...next.team],
        fails,
        success,
      });
      event(
        next,
        `第 ${next.quest} 项任务${success ? "成功" : "失败"}。${next.team.length - fails} 张成功票，${fails} 张失败票。`,
        { kind: "quest", success },
      );
      const successes = next.quests.filter((q) => q.success).length;
      const failures = next.quests.length - successes;
      next.cursor = 0;
      if (failures === 3) finish(next, "evil", "三项任务失败。");
      else if (successes === 3) {
        next.phase = "assassinationDiscussion";
        event(next, "三项任务成功。邪恶阵营开始私下讨论，随后由刺客指认梅林。");
      } else {
        next.quest++;
        next.proposal = 1;
        rotate(next);
        next.phase = "proposal";
        next.team = [];
      }
    }
  } else if (next.phase === "assassinationDiscussion") {
    const evil = next.players
      .filter((p) => ROLES[p.role].side === "evil")
      .map((p) => p.id);
    event(next, action.speech, { kind: "speech", actor, audience: evil });
    if (++next.cursor === evil.length) {
      next.phase = "assassination";
      next.cursor = 0;
    }
  } else if (next.phase === "assassination") {
    next.target = action.target;
    const hit = next.players[action.target].role === "merlin";
    event(next, `${name}指认${seatName(next, action.target)}为梅林。`, {
      kind: "assassination",
      actor,
    });
    finish(
      next,
      hit ? "evil" : "good",
      hit ? "刺客成功找到梅林。" : "刺杀落空，梅林存活。",
    );
  }
  next.revision++;
  return next;
}
export function parseResponse(text) {
  const clean = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  let result;
  try {
    result = JSON.parse(clean);
  } catch {
    throw new Error(
      "模型返回的内容不是有效 JSON。请检查模型是否支持结构化输出。",
    );
  }
  if (!result || typeof result !== "object" || Array.isArray(result))
    throw new Error("模型必须返回 JSON 对象。");
  return result;
}
export function restoreGame(value) {
  if (
    !value ||
    value.version !== VERSION ||
    !Array.isArray(value.players) ||
    !validRoster(value.players) ||
    (value.playerCount !== undefined &&
      value.playerCount !== value.players.length) ||
    !Object.hasOwn(PHASES, value.phase) ||
    !Array.isArray(value.events) ||
    !Array.isArray(value.logs) ||
    !Number.isInteger(value.revision) ||
    value.players.some(
      (p, i) => p.id !== i || !ROLES[p.role] || !Array.isArray(p.memory),
    )
  ) {
    throw new Error("存档格式不兼容，原存档已保留。请开始新局。");
  }
  const state = structuredClone(value);
  state.playerCount = state.players.length;
  for (const log of state.logs)
    if (log.status === "pending") {
      log.status = "interrupted";
      log.error = "页面关闭，请求未提交。";
    }
  return state;
}
