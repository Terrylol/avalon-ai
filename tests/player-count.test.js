import test from "node:test";
import assert from "node:assert/strict";
import {
  createGame,
  ROLES,
  ROLE_SETS,
  questSizes,
  nextActor,
  actionId,
  applyAction,
  restoreGame,
  privateKnowledge,
  visibleEvents,
} from "../public/engine.js";
import { demoResponse, buildMessages } from "../public/prompts.js";
import { archiveGame, experienceData } from "../server/knowledge.js";
import { calculateStatistics } from "../server/statistics.js";
function act(s, response) {
  const actor = nextActor(s);
  return applyAction(s, {
    id: actionId(s),
    actor,
    response: { notes: "观察信息。", ...response },
    messages: buildMessages(s, actor),
  });
}
function toVote(playerCount) {
  let s = createGame({ playerCount });
  s.leader = playerCount - 1;
  s = act(s, { team: [1, 2], speech: "讨论队伍。" });
  const spoken = [];
  while (s.phase === "discussion") {
    spoken.push(nextActor(s));
    s = act(s, { speech: "说明理由。" });
  }
  assert.deepEqual(
    spoken,
    Array.from(
      { length: playerCount },
      (_, i) => (playerCount - 1 + i) % playerCount,
    ),
  );
  return s;
}

test("5/6/7人身份配比、任务人数正确；旧5人存档兼容，异常身份组合拒绝", () => {
  for (const [count, good, evil, sizes] of [
    [5, 3, 2, [2, 3, 2, 3, 3]],
    [6, 4, 2, [2, 3, 4, 3, 4]],
    [7, 4, 3, [2, 3, 3, 4, 4]],
  ]) {
    const s = createGame({ playerCount: count });
    assert.equal(s.players.length, count);
    assert.equal(
      s.players.filter((p) => ROLES[p.role].side === "good").length,
      good,
    );
    assert.equal(
      s.players.filter((p) => ROLES[p.role].side === "evil").length,
      evil,
    );
    assert.deepEqual(questSizes(s), sizes);
    assert.equal(restoreGame(s).playerCount, count);
  }
  const old = createGame();
  delete old.playerCount;
  assert.equal(restoreGame(old).playerCount, 5);
  const bad = createGame({ playerCount: 6 });
  bad.players[0].role = "merlin";
  bad.players[1].role = "merlin";
  assert.throws(() => restoreGame(bad), /不兼容/);
  assert.throws(() => createGame({ playerCount: 8 }), /5、6或7/);
});

test("6人3票平票否决、4票通过；7人3票否决、4票通过；队长绕回1号", () => {
  for (const count of [6, 7])
    for (const approvals of [3, 4]) {
      let s = toVote(count);
      for (let i = 0; i < count; i++) s = act(s, { approve: i < approvals });
      assert.equal(s.phase, approvals === 4 ? "quest" : "proposal");
      if (approvals === 3) assert.equal(s.leader, 0);
    }
});

test("7人第4任务一败仍成功、两败失败；6人第4任务仍一败即失败", () => {
  for (const [count, fails, success] of [
    [7, 1, true],
    [7, 2, false],
    [6, 1, false],
  ]) {
    let s = createGame({ playerCount: count });
    s.quest = 4;
    s.quests = [
      { number: 1, success: true, fails: 0, team: [0, 1] },
      { number: 2, success: false, fails: 1, team: [0, 1, 2] },
      { number: 3, success: true, fails: 0, team: [0, 1, 2] },
    ];
    const evils = s.players
      .filter((p) => ROLES[p.role].side === "evil")
      .map((p) => p.id);
    const goods = s.players
      .filter((p) => ROLES[p.role].side === "good")
      .map((p) => p.id);
    const team = [
      ...evils.slice(0, 2),
      ...goods.slice(0, questSizes(s)[3] - 2),
    ];
    s = act(s, { team: team.map((id) => id + 1), speech: "第四任务组队。" });
    while (s.phase === "discussion") s = act(s, { speech: "讨论。" });
    while (s.phase === "vote") s = act(s, { approve: true });
    while (s.phase === "quest")
      s = act(s, {
        card: evils.slice(0, fails).includes(nextActor(s)) ? "fail" : "success",
      });
    assert.equal(s.quests.at(-1).fails, fails);
    assert.equal(s.quests.at(-1).success, success);
    assert.ok(
      s.events.some(
        (e) => e.kind === "quest" && e.quest === 4 && e.success === success,
      ),
    );
  }
});

test("7人邪恶互认全部队友，梅林看到三名邪恶，密议三人发言且正义不可见", () => {
  let s = createGame({ playerCount: 7 });
  const evil = s.players.filter((p) => ROLES[p.role].side === "evil"),
    merlin = s.players.find((p) => p.role === "merlin");
  for (const p of evil) {
    const own = privateKnowledge(s, p.id);
    for (const mate of evil.filter((e) => e.id !== p.id))
      assert.ok(own.includes(`${mate.id + 1}号 ${mate.name}`));
  }
  for (const p of evil)
    assert.ok(
      privateKnowledge(s, merlin.id).includes(`${p.id + 1}号 ${p.name}`),
    );
  s.phase = "assassinationDiscussion";
  s.cursor = 0;
  for (const p of evil) {
    assert.equal(nextActor(s), p.id);
    s = act(s, { speech: `密议内容${p.id}` });
  }
  assert.equal(s.phase, "assassination");
  for (const p of evil)
    assert.equal(
      visibleEvents(s, p.id).filter((e) => e.text.startsWith("密议内容"))
        .length,
      3,
    );
  assert.equal(
    visibleEvents(s, merlin.id).filter((e) => e.text.startsWith("密议内容"))
      .length,
    0,
  );
  const sys = buildMessages(s, evil[0].id)[0].content;
  assert.match(sys, /7人阿瓦隆/);
  assert.match(sys, /2、3、3、4、4/);
  assert.match(sys, /至少4票/);
  assert.match(sys, /第4项任务需要至少两张失败票/);
});

test("6/7号合法行动与上下文，越界拒绝；爪牙身份经验隔离且不带固定人名", () => {
  let s = createGame({
    playerCount: 7,
    experiences: [
      {
        id: "minion",
        revision: 1,
        pool: "minion",
        text: "邪恶者可以策略性提交成功票。",
      },
    ],
  });
  s.leader = 6;
  s = act(s, { team: [6, 7], speech: "选择后两个座位。" });
  assert.deepEqual(s.team, [5, 6]);
  const minion = s.players.find((p) => p.role === "minion");
  assert.equal(minion.experiences.length, 1);
  assert.ok(
    s.players
      .filter((p) => p.id !== minion.id)
      .every((p) => p.experiences.length === 0),
  );
  s.phase = "proposal";
  assert.throws(() => act(s, { team: [7, 8], speech: "越界。" }), /1–7/);
  assert.deepEqual(
    experienceData({ pool: "minion", text: "任务成功不能排除邪恶者。" }),
    { pool: "minion", text: "任务成功不能排除邪恶者。" },
  );
  assert.throws(
    () => experienceData({ pool: "general", text: "相信7号。" }),
    /座位/,
  );
  assert.throws(
    () => experienceData({ pool: "general", text: "相信诺拉。" }),
    /人名/,
  );
});

test("6/7人多局完整演示、检查点恢复和终局归档；统计按人数筛选", () => {
  const records = [];
  for (const playerCount of [6, 7])
    for (let n = 0; n < 15; n++) {
      let s = createGame({ playerCount, mode: "live" });
      let steps = 0;
      while (s.phase !== "ended" && steps++ < 300) {
        s = act(s, demoResponse(s, nextActor(s)));
        s = restoreGame(JSON.parse(JSON.stringify(s)));
      }
      assert.equal(s.phase, "ended");
      const data = archiveGame(s);
      assert.equal(data.players.length, playerCount);
      records.push({ kind: "review", id: s.id, data });
    }
  assert.equal(calculateStatistics(records, 6).games, 15);
  assert.equal(calculateStatistics(records, 7).seats.length, 7);
  assert.equal(calculateStatistics(records, 7).roles.loyal.games, 30);
  assert.equal(calculateStatistics(records, 7).roles.minion.games, 15);
});
