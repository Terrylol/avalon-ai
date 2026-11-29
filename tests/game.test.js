import test from "node:test";
import assert from "node:assert/strict";
import {
  createGame,
  actionId,
  nextActor,
  applyAction,
  validateAction,
  visibleEvents,
  restoreGame,
  ROLES,
  SIZES,
} from "../public/engine.js";
import { buildMessages, demoResponse } from "../public/prompts.js";
import {
  GameController,
  defaultConfig,
  CONFIG_KEY,
  SAVE_KEY,
} from "../public/controller.js";

function game() {
  const state = createGame({ random: () => 0.4 });
  state.players.forEach((p, i) => {
    p.role = Object.keys(ROLES)[i];
  });
  state.leader = 0;
  return state;
}
function act(state, response) {
  const actor = nextActor(state);
  return applyAction(state, {
    id: actionId(state),
    actor,
    response: { notes: "这是我自己的笔记。", ...response },
    messages: buildMessages(state, actor),
  });
}
function proposeAndDiscuss(state, team) {
  state = act(state, { team, speech: "这是我提议的队伍。" });
  for (let i = 0; i < 5; i++)
    state = act(state, { speech: `我对队伍的第${i + 1}次判断。` });
  assert.equal(state.phase, "vote");
  return state;
}
function vote(state, approve) {
  for (let i = 0; i < 5; i++) state = act(state, { approve });
  return state;
}
function quest(state, fail = false) {
  while (state.phase === "quest") {
    const evil = ROLES[state.players[nextActor(state)].role].side === "evil";
    state = act(state, { card: fail && evil ? "fail" : "success" });
  }
  return state;
}

test("五次拒队立即邪恶胜，队长逐次轮换", () => {
  let state = game();
  for (let i = 0; i < 5; i++) {
    assert.equal(state.leader, i);
    state = vote(proposeAndDiscuss(state, [1, 2]), false);
  }
  assert.equal(state.winner, "evil");
  assert.equal(state.rejected, 5);
  assert.equal(state.quests.length, 0);
});
test("任务人数、重复队员、过期行动和正义失败票必须拒绝", () => {
  const state = game();
  assert.throws(() => act(state, { team: [1, 1], speech: "提队" }), /不重复/);
  assert.throws(
    () => act(state, { team: [1, 2, 3], speech: "提队" }),
    /需要 2/,
  );
  const next = act(state, { team: [1, 2], speech: "提队" });
  assert.throws(
    () =>
      applyAction(next, {
        id: actionId(state),
        actor: 0,
        response: { notes: "", speech: "重复" },
      }),
    /过期/,
  );
  const voting = vote(proposeAndDiscuss(state, [1, 2]), true);
  assert.throws(() => act(voting, { card: "fail" }), /正义/);
});
test("三次任务失败、失败票一票生效、队长轮换和拒队重置", () => {
  let state = game();
  state = vote(proposeAndDiscuss(state, [1, 2]), false);
  for (let n = 0; n < 3; n++) {
    const team = SIZES[n] === 2 ? [1, 4] : [1, 2, 4];
    state = vote(proposeAndDiscuss(state, team), true);
    assert.equal(state.rejected, 0);
    state = quest(state, true);
    assert.equal(state.quests[n].fails, 1);
  }
  assert.equal(state.winner, "evil");
  assert.equal(state.quests.length, 3);
});
function toAssassination() {
  let state = game();
  for (let n = 0; n < 3; n++)
    state = quest(
      vote(proposeAndDiscuss(state, SIZES[n] === 2 ? [1, 2] : [1, 2, 3]), true),
    );
  assert.equal(state.phase, "assassinationDiscussion");
  state = act(state, { speech: "邪恶密议只有队友可以看见。" });
  state = act(state, { speech: "我会作出最终指认。" });
  return state;
}
test("三次成功后必须密议与刺杀，命中梅林邪恶胜、落空正义胜", () => {
  const state = toAssassination();
  assert.equal(state.winner, null);
  assert.equal(act(state, { target: 1 }).winner, "evil");
  assert.equal(act(state, { target: 2 }).winner, "good");
  assert.throws(() => act(state, { target: 4 }), /正义阵营/);
  assert.ok(
    !visibleEvents(state, "public").some((e) =>
      e.text.includes("邪恶密议只有"),
    ),
  );
  assert.ok(
    !visibleEvents(state, 0).some((e) => e.text.includes("邪恶密议只有")),
  );
  assert.ok(
    visibleEvents(state, 3).some((e) => e.text.includes("邪恶密议只有")),
  );
});
test("秘密组队票、任务票与其他人的笔记不进入另一个角色的请求", () => {
  let state = proposeAndDiscuss(game(), [1, 4]);
  state.players[0].notes = "ONLY_PLAYER_0_NOTES";
  state = act(state, { approve: false, notes: "SECRET_VOTE_0" });
  const input = JSON.stringify(buildMessages(state, 1));
  assert.ok(!input.includes("SECRET_VOTE_0"));
  assert.ok(!input.includes("ONLY_PLAYER_0_NOTES"));
  assert.ok(!visibleEvents(state).some((e) => e.kind === "vote"));
  for (let i = 1; i < 5; i++) state = act(state, { approve: true });
  assert.ok(visibleEvents(state).some((e) => e.kind === "vote"));
  state = act(state, { card: "success", notes: "SECRET_CARD_0" });
  assert.ok(!JSON.stringify(buildMessages(state, 3)).includes("SECRET_CARD_0"));
  assert.ok(!visibleEvents(state).some((e) => e.kind === "quest"));
  state = act(state, { card: "fail" });
  const result = visibleEvents(state).find((e) => e.kind === "quest");
  assert.match(result.text, /1 张失败票/);
  assert.ok(!Object.hasOwn(result, "cards"));
});
test("角色历史逐轮积累，不复制整份旧 user 消息，增量事件指针可恢复", () => {
  let state = game();
  state = act(state, { team: [1, 2], speech: "提队" });
  state = act(state, { speech: "我的讨论" });
  assert.deepEqual(
    state.players[0].memory.map((m) => m.role),
    ["user", "assistant", "user", "assistant"],
  );
  const restored = restoreGame(JSON.parse(JSON.stringify(state)));
  assert.deepEqual(buildMessages(restored, 0), buildMessages(state, 0));
});
test("不同身份的起始信息遵守视角边界", () => {
  const state = game();
  const loyal = buildMessages(state, 2)[0].content;
  const merlin = buildMessages(state, 0)[0].content;
  const percival = buildMessages(state, 1)[0].content;
  assert.match(loyal, /你不知道其他人的身份/);
  assert.match(merlin, /4号 凯尔、5号 薇恩/);
  assert.match(percival, /1号 艾琳、4号 凯尔/);
  assert.ok(!loyal.includes("4号 凯尔，身份为莫甘娜"));
});
test("多次随机演示均在有限行动内结束，每次行动可存档恢复", () => {
  for (let i = 0; i < 40; i++) {
    let state = createGame({ mode: "demo" });
    let count = 0;
    while (state.phase !== "ended" && count++ < 130) {
      const actor = nextActor(state);
      state = act(state, demoResponse(state, actor));
      state = restoreGame(JSON.parse(JSON.stringify(state)));
    }
    assert.ok(state.winner, `第${i}局未结束`);
    assert.ok(state.quests.length <= 5);
  }
});

class Storage {
  values = new Map();
  getItem(k) {
    return this.values.get(k) || null;
  }
  setItem(k, v) {
    this.values.set(k, v);
  }
  removeItem(k) {
    this.values.delete(k);
  }
}
test("失败自动重试一次，失败响应只记日志，重试成功仅提交一次", async () => {
  let calls = 0;
  const control = new GameController({
    storage: new Storage(),
    request: async () => {
      if (++calls === 1) return { content: "invalid" };
      return {
        content: JSON.stringify({
          team: [1, 2],
          speech: "提队",
          notes: "记住本次提队",
        }),
      };
    },
  });
  control.start("live");
  await control.step();
  assert.equal(calls, 2);
  assert.equal(control.game.revision, 1);
  assert.deepEqual(
    control.game.logs.map((l) => l.status),
    ["failed", "success"],
  );
  assert.equal(control.game.players[control.game.leader].memory.length, 2);
  assert.equal(control.busy, false);
});
test("两次失败暂停，恢复配置后可从原行动继续", async () => {
  const storage = new Storage();
  const control = new GameController({
    storage,
    request: async () => {
      throw new Error("网络断开");
    },
  });
  control.start("live");
  control.auto = true;
  await control.step();
  assert.equal(control.auto, false);
  assert.equal(control.game.revision, 0);
  assert.equal(control.game.logs.length, 2);
  assert.match(control.error, /网络断开/);
  const recovered = new GameController({
    storage,
    request: async () => ({
      content: JSON.stringify({ team: [1, 2], speech: "恢复提队", notes: "" }),
    }),
  });
  await recovered.step();
  assert.equal(recovered.game.revision, 1);
  assert.equal(
    recovered.game.events.filter((e) => e.kind === "proposal").length,
    1,
  );
});
test("请求进行中暂停会提交当前行动，新局阻止旧响应污染", async () => {
  let respond;
  const control = new GameController({
    storage: new Storage(),
    request: () =>
      new Promise((resolve) => {
        respond = resolve;
      }),
  });
  control.start("live");
  control.auto = true;
  const pending = control.step();
  control.pause();
  respond({
    content: JSON.stringify({
      team: [1, 2],
      speech: "完成当前行动",
      notes: "",
    }),
  });
  await pending;
  assert.equal(control.game.revision, 1);
  assert.equal(control.auto, false);
  const stale = control.step();
  control.start("live");
  respond({ content: JSON.stringify({ speech: "旧局回答", notes: "" }) });
  await stale;
  assert.equal(control.game.revision, 0);
  assert.ok(!JSON.stringify(control.game).includes("旧局回答"));
});
test("Key 默认不持久化，也不进入存档或请求日志", async () => {
  const storage = new Storage();
  const control = new GameController({ storage });
  const config = defaultConfig();
  config.apiKey = "secret-test-key";
  control.setConfig(config);
  control.start("demo");
  await control.step();
  assert.equal(storage.getItem(CONFIG_KEY), null);
  assert.ok(!storage.getItem(SAVE_KEY).includes("secret-test-key"));
  config.remember = true;
  control.setConfig(config);
  assert.ok(storage.getItem(CONFIG_KEY).includes("secret-test-key"));
  config.remember = false;
  control.setConfig(config);
  assert.equal(storage.getItem(CONFIG_KEY), null);
});
test("行动提交后保存失败，保留内存进度并暂停，不重复调用模型", async () => {
  const storage = new Storage();
  let writes = 0;
  let calls = 0;
  storage.setItem = (key, value) => {
    if (++writes === 3) throw new Error("quota");
    storage.values.set(key, value);
  };
  const control = new GameController({
    storage,
    request: async () => {
      calls++;
      return {
        content: JSON.stringify({
          team: [1, 2],
          speech: "唯一的一次提队",
          notes: "",
        }),
      };
    },
  });
  control.start("live");
  control.auto = true;
  await control.step();
  assert.equal(calls, 1);
  assert.equal(control.game.revision, 1);
  assert.equal(control.auto, false);
  assert.match(control.error, /存储/);
  assert.equal(
    control.game.events.filter((e) => e.kind === "proposal").length,
    1,
  );
});
