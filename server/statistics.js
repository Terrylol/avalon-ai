import { ROLES, PERSONAS } from "../public/engine.js";
const empty = () => ({ games: 0, wins: 0, losses: 0, winRate: null });
function add(row, won) {
  row.games++;
  row[won ? "wins" : "losses"]++;
  row.winRate = row.wins / row.games;
}
export function calculateStatistics(records, playerCount = null) {
  const games = [
    ...new Map(
      records
        .filter(
          (r) =>
            r.data.mode === "live" &&
            (!playerCount || r.data.players.length === playerCount),
        )
        .map((r) => [r.data.gameId, r.data]),
    ).values(),
  ];
  const roles = Object.fromEntries(
    Object.keys(ROLES).map((role) => [role, empty()]),
  );
  const seats = Array.from(
    {
      length: Math.max(
        5,
        playerCount || 0,
        ...games.map((g) => g.players.length),
      ),
    },
    (_, id) => ({
      id,
      name: PERSONAS[id][0],
      ...empty(),
      roles: Object.fromEntries(
        Object.keys(ROLES).map((role) => [role, empty()]),
      ),
    }),
  );
  const sides = { good: empty(), evil: empty() };
  let questTotal = 0,
    questSuccess = 0,
    assassinations = 0,
    hits = 0;
  for (const g of games) {
    add(sides.good, g.winner === "good");
    add(sides.evil, g.winner === "evil");
    for (const p of g.players) {
      const won = ROLES[p.role].side === g.winner;
      add(roles[p.role], won);
      seats[p.id].name = p.name;
      add(seats[p.id], won);
      add(seats[p.id].roles[p.role], won);
    }
    questTotal += g.quests.length;
    questSuccess += g.quests.filter((q) => q.success).length;
    if (
      Number.isInteger(g.state?.target) ||
      g.events.some((e) => e.kind === "assassination")
    ) {
      assassinations++;
      if (g.winner === "evil") hits++;
    }
  }
  return {
    games: games.length,
    roles,
    seats,
    sides,
    quests: {
      total: questTotal,
      success: questSuccess,
      rate: questTotal ? questSuccess / questTotal : null,
    },
    assassinations: {
      total: assassinations,
      hits,
      rate: assassinations ? hits / assassinations : null,
    },
  };
}
