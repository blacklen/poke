/**
 * The rules of a game: lives, money, season stats. No storage or Slack here.
 * The order of the events never matters: people may write them down late.
 */

export const MAX_PLAYERS = 20; // keeps the whole game inside one Slack message
export const STICKER_MAX_LIVES = 2; // with more lives than this, a winner gets the money but no sticker
export const DEFAULT_LIFE_PRICE = 20_000;
export const DEFAULT_KILL_REWARD = 8_000;

export type GameEvent =
  | { type: "kill"; killer: string; player: string }
  | { type: "rebuy"; player: string };

export interface GameSetup {
  players: string[];
  lifePrice: number;
  killReward: number;
}

export interface PlayerState {
  userId: string;
  lives: number; // lives paid for
  deaths: number;
  left: number; // lives not lost yet; below 0 = more deaths written down than lives
  kills: number;
}

export function playerStates(setup: GameSetup, events: GameEvent[]): PlayerState[] {
  return setup.players.map((userId) => {
    const lives = 1 + events.filter((e) => e.type === "rebuy" && e.player === userId).length;
    const deaths = events.filter((e) => e.type === "kill" && e.player === userId).length;
    const kills = events.filter((e) => e.type === "kill" && e.killer === userId).length;
    return { userId, lives, deaths, left: lives - deaths, kills };
  });
}

/** The winner, once the events are complete: everyone else lost every life they had. */
export function findWinner(setup: GameSetup, events: GameEvent[]): string | null {
  const states = playerStates(setup, events);
  const alive = states.filter((s) => s.left > 0);
  return alive.length === 1 && states.every((s) => s.left >= 0) ? alive[0].userId : null;
}

export type SetupProblem = "few_players" | "many_players" | "life_price" | "kill_reward";

export function checkSetup(setup: GameSetup): SetupProblem | null {
  if (setup.players.length < 2) return "few_players";
  if (setup.players.length > MAX_PLAYERS) return "many_players";
  if (!Number.isSafeInteger(setup.lifePrice) || setup.lifePrice < 0) return "life_price";
  // Above half a life, the pot may not cover the kills and the runner-up's money back
  if (
    !Number.isSafeInteger(setup.killReward) ||
    setup.killReward < 0 ||
    setup.killReward * 2 > setup.lifePrice
  ) {
    return "kill_reward";
  }
  return null;
}

export interface PlayerResult {
  userId: string;
  kills: number;
  lives: number;
  net: number; // money won minus money paid
}

/**
 * Final result: winner, runner-up, then the others by money. Null while events are missing.
 * The pot pays each kill, gives the runner-up their lives back, and the winner takes the rest.
 */
export function gameResult(
  setup: GameSetup,
  events: GameEvent[],
  runnerUp: string
): PlayerResult[] | null {
  const winner = findWinner(setup, events);
  if (!winner || runnerUp === winner || !setup.players.includes(runnerUp)) {
    return null;
  }
  const states = playerStates(setup, events);
  const paid = (s: PlayerState) => s.lives * setup.lifePrice;
  const bounty = (s: PlayerState) => s.kills * setup.killReward;
  const pot = states.reduce((sum, s) => sum + paid(s), 0);
  const bounties = states.reduce((sum, s) => sum + bounty(s), 0);
  const refund = paid(states.find((s) => s.userId === runnerUp)!);

  const place = (id: string) => (id === winner ? 0 : id === runnerUp ? 1 : 2);
  return states
    .map((s) => {
      const prize = [pot - bounties - refund, refund, 0][place(s.userId)];
      return { userId: s.userId, kills: s.kills, lives: s.lives, net: bounty(s) + prize - paid(s) };
    })
    .sort((a, b) => place(a.userId) - place(b.userId) || b.net - a.net);
}

export interface PlayerStats {
  userId: string;
  kills: number;
  net: number;
}

/** A title and everyone sharing it. */
export interface Title {
  userIds: string[];
  value: number;
}

export interface SeasonStats {
  games: number;
  players: PlayerStats[];
  titles: {
    kills: Title | null;
    runnerUp: Title | null;
    deaths: Title | null;
    rebuys: Title | null;
    prey: { pairs: { killer: string; player: string }[]; value: number } | null;
    richest: Title | null;
    poorest: Title | null;
  };
}

function add(map: Map<string, number>, key: string, amount: number): void {
  map.set(key, (map.get(key) ?? 0) + amount);
}

/** Everyone with the highest value, or null if nobody is above 0. */
function top(map: Map<string, number>): Title | null {
  const value = Math.max(0, ...map.values());
  if (value === 0) return null;
  return { userIds: [...map].filter(([, v]) => v === value).map(([id]) => id), value };
}

export function seasonStats(
  games: { setup: GameSetup; events: GameEvent[]; runnerUp?: string }[]
): SeasonStats {
  const kills = new Map<string, number>();
  const net = new Map<string, number>();
  const runnerUp = new Map<string, number>();
  const deaths = new Map<string, number>();
  const rebuys = new Map<string, number>();
  const pairs = new Map<string, number>();
  let counted = 0;

  for (const { setup, events, runnerUp: second } of games) {
    const result = gameResult(setup, events, second ?? "");
    if (!result) continue;
    counted += 1;
    for (const player of result) {
      add(kills, player.userId, player.kills);
      add(net, player.userId, player.net);
      add(rebuys, player.userId, player.lives - 1);
    }
    add(runnerUp, result[1].userId, 1);
    for (const event of events) {
      if (event.type !== "kill") continue;
      add(pairs, `${event.killer} ${event.player}`, 1);
      add(deaths, event.player, 1);
    }
  }

  const prey = top(pairs);
  const poorest = top(new Map([...net].map(([id, v]) => [id, -v])));
  return {
    games: counted,
    players: [...kills].map(([userId, count]) => ({
      userId,
      kills: count,
      net: net.get(userId) ?? 0,
    })),
    titles: {
      kills: top(kills),
      runnerUp: top(runnerUp),
      deaths: top(deaths),
      rebuys: top(rebuys),
      // Once is not a habit
      prey:
        prey && prey.value >= 2
          ? {
              value: prey.value,
              pairs: prey.userIds.map((pair) => {
                const [killer, player] = pair.split(" ");
                return { killer, player };
              }),
            }
          : null,
      richest: top(net),
      poorest: poorest && { ...poorest, value: -poorest.value },
    },
  };
}

/** The highest milestone passed when going from `before` to `after` kills: 10, 25, 50, then every 100. */
export function killMilestone(before: number, after: number): number | null {
  const reached = [10, 25, 50, Math.floor(after / 100) * 100].filter(
    (m) => m > 0 && before < m && after >= m
  );
  return reached.length > 0 ? Math.max(...reached) : null;
}
