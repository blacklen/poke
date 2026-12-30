import test from "node:test";
import assert from "node:assert/strict";
import { checkSetup, findWinner, gameResult, killMilestone, seasonStats } from "../src/game.ts";

const kill = (killer, player) => ({ type: "kill", killer, player });
const rebuy = (player) => ({ type: "rebuy", player });
const setup = {
  players: ["ann", "bob", "cat", "dan", "eve", "fay"],
  lifePrice: 20000,
  killReward: 8000,
};
// A full game with one bought life
const events = [
  kill("ann", "bob"),
  rebuy("bob"),
  kill("ann", "cat"),
  kill("dan", "bob"),
  kill("ann", "eve"),
  kill("ann", "fay"),
  kill("ann", "dan"),
];
const shuffle = (list) =>
  list.map((e) => [Math.random(), e]).sort((a, b) => a[0] - b[0]).map(([, e]) => e);
const total = (result) => result.reduce((sum, p) => sum + p.net, 0);

test("full game: money, whatever the order of the lines", () => {
  for (let n = 0; n < 50; n++) {
    const result = gameResult(setup, shuffle(events), "dan");
    assert.deepEqual(result.slice(0, 2).map((p) => [p.userId, p.kills, p.net]), [
      ["ann", 5, 92000],
      ["dan", 1, 8000],
    ]);
    const net = Object.fromEntries(result.map((p) => [p.userId, p.net]));
    assert.deepEqual([net.bob, net.cat, net.eve, net.fay], [-40000, -20000, -20000, -20000]);
  }
});

test("no winner while lines are missing or there is one too many", () => {
  assert.equal(findWinner(setup, events), "ann");
  for (let i = 0; i < events.length; i++) {
    assert.equal(findWinner(setup, events.filter((_, j) => j !== i)), null);
  }
  assert.equal(findWinner(setup, [...events, kill("ann", "cat")]), null);
  assert.equal(findWinner(setup, [...events, kill("cat", "ann")]), null);
});

test("runner-up gets both lives back, and must be someone who lost", () => {
  const result = gameResult(setup, events, "bob");
  assert.equal(result.find((p) => p.userId === "bob").net, 0);
  assert.equal(total(result), 0);
  assert.equal(gameResult(setup, events, "ann"), null);
  assert.equal(gameResult(setup, events, "zed"), null);
});

test("money always adds up to 0 and the winner's prize is never negative", () => {
  const any = (list) => list[Math.floor(Math.random() * list.length)];
  for (let n = 0; n < 3000; n++) {
    const players = Array.from({ length: 2 + (n % 9) }, (_, i) => `p${i}`);
    const s = { players, lifePrice: 20000, killReward: 10000 };
    const winner = any(players);
    const list = [];
    for (const p of players) {
      const lives = any([1, 2]);
      if (lives === 2) list.push(rebuy(p));
      const deaths = p === winner ? any([0, lives - 1]) : lives;
      for (let i = 0; i < deaths; i++) list.push(kill(any(players.filter((x) => x !== p)), p));
    }
    const result = gameResult(s, shuffle(list), any(players.filter((p) => p !== winner)));
    assert.equal(result[0].userId, winner);
    assert.equal(total(result), 0);
    const [w] = result;
    assert.ok(w.net + w.lives * 20000 - w.kills * 10000 >= 0);
  }
});

test("setup limits", () => {
  assert.equal(checkSetup(setup), null);
  assert.equal(checkSetup({ ...setup, players: ["a"] }), "few_players");
  assert.equal(checkSetup({ ...setup, players: Array.from({ length: 21 }, String) }), "many_players");
  assert.equal(checkSetup({ ...setup, lifePrice: NaN }), "life_price");
  assert.equal(checkSetup({ ...setup, killReward: 10001 }), "kill_reward");
});

test("season titles", () => {
  const game = { setup, events, runnerUp: "dan" };
  const stats = seasonStats([game, game]);
  assert.equal(stats.games, 2);
  assert.deepEqual(stats.titles.kills, { userIds: ["ann"], value: 10 });
  assert.deepEqual(stats.titles.runnerUp, { userIds: ["dan"], value: 2 });
  assert.deepEqual(stats.titles.deaths, { userIds: ["bob"], value: 4 });
  assert.deepEqual(stats.titles.rebuys, { userIds: ["bob"], value: 2 });
  assert.deepEqual(stats.titles.richest, { userIds: ["ann"], value: 184000 });
  assert.deepEqual(stats.titles.poorest, { userIds: ["bob"], value: -80000 });
  assert.equal(stats.titles.prey.value, 2);
});

test("milestones", () => {
  assert.equal(killMilestone(9, 10), 10);
  assert.equal(killMilestone(10, 12), null);
  assert.equal(killMilestone(98, 103), 100);
  assert.equal(killMilestone(299, 300), 300);
});
