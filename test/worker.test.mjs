// Runs the real Worker locally with a fake Slack: every call to slack.com is recorded, none leaves.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { build } from "esbuild";
import { Miniflare, Response } from "miniflare";

const SECRET = "test";
const CHANNEL = "C1";
const ADMIN = "UADMIN";
const [ANN, BOB, CAT, DAN, EVE, FAY] = ["UANN", "UBOB", "UCAT", "UDAN", "UEVE", "UFAY"];

const bundle = await build({
  entryPoints: ["src/index.ts"],
  bundle: true,
  format: "esm",
  write: false,
});

async function start(t) {
  const calls = [];
  let failPosts = false;
  let ts = 0;
  const mf = new Miniflare({
    modules: true,
    script: bundle.outputFiles[0].text,
    compatibilityDate: "2025-01-01",
    kvNamespaces: ["LEADERBOARD", "ARCHIVE"],
    d1Databases: ["GAMES"],
    bindings: { SLACK_SIGNING_SECRET: SECRET, SLACK_BOT_TOKEN: "x", RESET_ALLOWED_USERS: ADMIN },
    outboundService: async (request) => {
      const method = new URL(request.url).pathname.split("/").pop();
      if (method === "users.info") {
        const id = new URL(request.url).searchParams.get("user");
        if (id === "UGONE") return Response.json({ ok: false, error: "user_not_found" });
        // Bob and Cat picked the same display name
        const display_name = ["UBOB", "UCAT"].includes(id) ? "Sam" : `Name ${id}`;
        return Response.json({ ok: true, user: { name: id.toLowerCase(), profile: { display_name } } });
      }
      const body = await request.json();
      calls.push({ method, body });
      if (failPosts && method === "chat.postMessage" && body.channel === CHANNEL) {
        return Response.json({ ok: false, error: "not_in_channel" });
      }
      return Response.json({ ok: true, ts: `100.${++ts}` });
    },
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("GAMES");
  const sql = readFileSync("migrations/0001_games.sql", "utf8").replace(/--.*$/gm, "");
  for (const statement of sql.split(";").filter((s) => s.trim())) {
    await db.prepare(statement).run();
  }

  const send = async (params) => {
    const body = new URLSearchParams(params).toString();
    const time = String(Math.floor(Date.now() / 1000));
    const signature =
      "v0=" + createHmac("sha256", SECRET).update(`v0:${time}:${body}`).digest("hex");
    const response = await mf.dispatchFetch("http://localhost/", {
      method: "POST",
      body,
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Slack-Signature": signature,
        "X-Slack-Request-Timestamp": time,
      },
    });
    const text = await response.text();
    assert.equal(response.status, 200);
    return text ? JSON.parse(text) : null;
  };
  const command = (text, user = ADMIN) =>
    send({ text, channel_id: CHANNEL, user_id: user, trigger_id: "T" });
  const interact = (payload) =>
    send({ payload: JSON.stringify({ user: { id: ADMIN }, trigger_id: "T", ...payload }) });
  const submit = (callback_id, private_metadata, fields) =>
    interact({
      type: "view_submission",
      view: {
        callback_id,
        private_metadata,
        state: {
          values: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, { [k]: v }])),
        },
      },
    });
  // Background work is done once Slack has been quiet for a moment
  const settle = async () => {
    for (let quiet = 0, seen = calls.length; quiet < 6; quiet++) {
      await new Promise((r) => setTimeout(r, 40));
      if (calls.length !== seen) [quiet, seen] = [0, calls.length];
    }
  };
  /** The game message as people see it now, and its buttons. */
  const message = () =>
    calls.filter(
      (c) => c.body.text === "🃏 Ván poker" && ["chat.postMessage", "chat.update"].includes(c.method)
    ).at(-1).body;
  const click = async (action) => {
    await interact({
      type: "block_actions",
      actions: [action],
      response_url: "https://hooks.slack.com/respond",
    });
    await settle();
  };
  /** Press a button, or pick a choice of the "⋯" menu, by the text people see. */
  const press = async (label) => {
    const { elements } = message().blocks.find((b) => b.type === "actions");
    const found = elements.find((b) => b.text?.text === label);
    if (found) return click({ action_id: found.action_id, value: found.value });
    const menu = elements.find((b) => b.type === "overflow");
    const selected_option = menu.options.find((o) => o.text.text === label);
    return click({ action_id: menu.action_id, selected_option });
  };
  const startGame = async (players = [ANN, BOB, CAT, DAN, EVE, FAY]) => {
    const answer = await submit("game_start", CHANNEL, {
      players: { selected_users: players },
      life_price: { value: "20000" },
      kill_reward: { value: "8000" },
    });
    await settle();
    return answer;
  };
  const lastModal = () => calls.filter((c) => c.method === "views.open").at(-1).body.view;
  const kill = async (killer, ...dead) => {
    await press("Ghi kill");
    const answer = await submit("game_kill", lastModal().private_metadata, {
      killer: { selected_option: { value: killer } },
      dead: { selected_options: dead.map((value) => ({ value })) },
    });
    await settle();
    return answer;
  };
  const rebuy = async (buyer) => {
    await press("Mua thêm mạng");
    const answer = await submit("game_rebuy", lastModal().private_metadata, {
      buyer: { selected_option: { value: buyer } },
    });
    await settle();
    return answer;
  };
  const events = async () =>
    JSON.parse((await db.prepare("SELECT data FROM games ORDER BY id DESC").first()).data).events;
  /** Pick a line and mode in the edit popup, as a person would, and save. */
  const edit = async (line, mode, people = {}) => {
    await press("Sửa diễn biến");
    const opened = lastModal();
    const values = {
      line: { line: { selected_option: { value: String(line) } } },
      mode: { mode: { selected_option: { value: mode } } },
    };
    await interact({
      type: "block_actions",
      actions: [{ action_id: "line" }],
      view: { ...opened, id: "V1", state: { values } },
    });
    await settle();
    const redrawn = calls.filter((c) => c.method === "views.update").at(-1).body.view;
    for (const block of redrawn.blocks.slice(2)) {
      const name = block.element.action_id;
      const value = people[name] ?? block.element.initial_option?.value;
      values[block.block_id] = { [name]: { selected_option: value ? { value } : null } };
    }
    const answer = await interact({
      type: "view_submission",
      view: { ...redrawn, state: { values } },
    });
    await settle();
    return answer;
  };
  const saveEnd = async (runnerUp) => {
    const view = lastModal();
    const guess = view.blocks.at(-1).element?.initial_option?.value;
    const answer = await submit("game_end", view.private_metadata, {
      runner_up: { selected_option: { value: runnerUp ?? guess } },
    });
    await settle();
    return answer;
  };
  const end = async (runnerUp) => {
    await press("End");
    return saveEnd(runnerUp);
  };
  const cancel = async () => {
    await press("Hủy ván");
    await submit("game_cancel_confirmed", lastModal().private_metadata, {});
    await settle();
  };
  const playFullGame = async () => {
    await startGame();
    await kill(ANN, BOB);
    await rebuy(BOB);
    await kill(ANN, CAT);
    await kill(DAN, BOB);
    await kill(ANN, EVE);
    await kill(ANN, FAY);
    await kill(ANN, DAN);
  };
  return {
    calls, db, command, interact, submit, press, startGame, kill, rebuy, edit, events, end, saveEnd, cancel, message, playFullGame, settle, lastModal,
    failPosts: (value) => (failPosts = value),
  };
}

const text = (body) => JSON.stringify(body);

// Each test has its own Worker and storage, so they can run side by side
describe("worker", { concurrency: 8 }, () => {
test("a whole game: thread summary, sticker post, board", async (t) => {
  const s = await start(t);
  assert.equal(await s.command("start"), null);
  assert.equal(s.lastModal().callback_id, "game_start");

  await s.playFullGame();
  assert.match(text(s.message()), /Còn 1 người/);
  await s.press("End");
  assert.match(text(s.lastModal()), /<@UANN> thắng/);
  assert.equal(s.lastModal().blocks.at(-1).element.initial_option.value, DAN);
  assert.equal(s.calls.filter((c) => c.body.thread_ts).length, 0);

  await s.saveEnd();
  const summary = text(s.calls.find((c) => c.body.thread_ts).body);
  assert.match(summary, /UANN>  🔪 5  💰 \*\+92k\*/);
  assert.match(summary, /UDAN>  🔪 1  💰 \*\+8k\*/);
  assert.match(summary, /UBOB>  🔪 0  💰 \*-40k\*  \(2 mạng\)/);
  assert.equal(s.message().blocks.some((b) => b.type === "actions"), false);
  const sticker = s.calls.filter(
    (c) => c.method === "chat.postMessage" && c.body.blocks?.some((b) => b.type === "image")
  );
  assert.equal(sticker.length, 1);
  assert.match(sticker[0].body.text, /UANN/);

  const board = text(await s.command("leaderboard"));
  assert.match(board, /🥇 <@UANN>  🌟 \*1\*  🔪 5  💰 \+92k/);
  assert.match(board, /Vua về nhì.*UDAN/);
  assert.match(board, /Cây ATM.*UBOB> \(-40k\)/);
});

test("lines in any order; End says what is missing", async (t) => {
  const s = await start(t);
  await s.startGame([ANN, BOB, CAT]);
  await s.kill(ANN, CAT);
  await s.press("End");
  assert.equal(s.lastModal().submit, undefined);
  assert.match(text(s.lastModal()), /Chưa End được.*Còn 2 người chưa chết: <@UANN>, <@UBOB>/);
  // Bob's second death is written down before the life he bought
  await s.kill(CAT, BOB);
  await s.kill(ANN, BOB);
  await s.press("End");
  assert.match(text(s.lastModal()), /<@UBOB> chết 2 lần mà chỉ có 1 mạng/);
  await s.rebuy(BOB);
  assert.equal(await s.end(CAT), null);
  assert.match(text(s.calls.find((c) => c.body.thread_ts).body), /🥈 <@UCAT> về nhì/);
});

test("two people confirm End together: one sticker", async (t) => {
  const s = await start(t);
  await s.playFullGame();
  await s.press("End");
  await Promise.all([s.saveEnd(), s.saveEnd()]);
  assert.match(text(await s.command("leaderboard")), /UANN>  🌟 \*1\*/);
  assert.equal(s.calls.filter((c) => c.body.thread_ts).length, 1);
});

test("two people save different kills together: both are kept", async (t) => {
  const s = await start(t);
  await s.startGame();
  await s.press("Ghi kill");
  const save = (dead) =>
    s.submit("game_kill", s.lastModal().private_metadata, {
      killer: { selected_option: { value: ANN } },
      dead: { selected_options: [{ value: dead }] },
    });
  assert.deepEqual(await Promise.all([save(BOB), save(CAT)]), [null, null]);
  assert.deepEqual((await s.events()).map((e) => e.player).sort(), [BOB, CAT]);
});

test("one death per person per line, no killing yourself", async (t) => {
  const s = await start(t);
  await s.startGame();
  assert.equal(await s.kill(ANN, BOB, CAT), null);
  assert.equal((await s.events()).length, 2);
  assert.ok((await s.kill(ANN, ANN)).errors.dead);
});

test("a winner on the third life gets the money but no sticker", async (t) => {
  const s = await start(t);
  await s.startGame([ANN, BOB, CAT]);
  await s.kill(BOB, ANN);
  await s.rebuy(ANN);
  await s.kill(BOB, ANN);
  await s.rebuy(ANN);
  assert.match(text(s.message()), /<@UANN> \(đã dùng 3 mạng, thắng không có sticker\)/);
  await s.kill(ANN, CAT);
  await s.kill(ANN, BOB);
  await s.press("End");
  assert.match(text(s.lastModal()), /thắng, không nhận sticker vì đã dùng 3 mạng/);
  await s.saveEnd();
  assert.equal(s.calls.some((c) => c.body.blocks?.some((b) => b.type === "image")), false);
  // Pot 100k: 32k for kills, 20k back to Bob, 48k + 16k to Ann, who paid 60k
  assert.match(text(await s.command("leaderboard")), /UANN>  🌟 \*0\*  🔪 2  💰 \+4k/);
});

test("change or remove any line", async (t) => {
  const s = await start(t);
  await s.playFullGame();
  assert.equal(await s.edit(2, "change", { killer: DAN }), null);
  assert.deepEqual((await s.events())[2], { type: "kill", killer: DAN, player: CAT });
  assert.equal(await s.edit(1, "change", { buyer: CAT }), null);
  assert.deepEqual((await s.events())[1], { type: "rebuy", player: CAT });
  assert.equal(await s.edit(0, "remove"), null);
  assert.equal((await s.events()).length, 6);
  assert.ok((await s.edit(1, "change", { killer: CAT, dead: CAT })).errors.line);
});

test("an edit popup opened before someone else's change saves nothing", async (t) => {
  const s = await start(t);
  await s.startGame();
  await s.kill(ANN, BOB);
  await s.press("Sửa diễn biến");
  const old = s.lastModal();
  await s.kill(ANN, CAT);
  const answer = await s.submit("game_edit", old.private_metadata, {
    line: { selected_option: { value: "0" } },
    mode: { selected_option: { value: "remove" } },
  });
  assert.equal(answer.response_action, "update");
  assert.equal((await s.events()).length, 2);
});

test("people who played before can be ticked, at the start and when added later", async (t) => {
  const s = await start(t);
  await s.command("start");
  assert.equal(s.lastModal().blocks[0].element.type, "multi_users_select");
  await s.startGame([ANN, BOB, CAT, DAN]);
  await s.cancel();

  await s.command("start");
  const ticks = s.lastModal().blocks[0];
  assert.equal(ticks.element.type, "checkboxes");
  assert.deepEqual(ticks.element.options.map((o) => o.value), [ANN, BOB, CAT, DAN]);
  await s.interact({
    type: "view_submission",
    view: {
      callback_id: "game_start",
      private_metadata: CHANNEL,
      state: {
        values: {
          [ticks.block_id]: { regulars: { selected_options: [{ value: ANN }, { value: BOB }] } },
          players: { players: { selected_users: [EVE] } },
          life_price: { life_price: { value: "20000" } },
          kill_reward: { kill_reward: { value: "8000" } },
        },
      },
    },
  });
  await s.settle();
  assert.match(text(s.message()), /còn 3\/3 người/);

  await s.press("Thêm người");
  assert.deepEqual(s.lastModal().blocks[0].element.options.map((o) => o.value), [CAT, DAN]);
  assert.equal(s.lastModal().blocks.length, 2); // nothing about money
  await s.submit("game_add", s.lastModal().private_metadata, { players: { selected_users: [FAY] } });
  await s.settle();
  assert.match(text(s.message()), /còn 4\/4 người/);
  await s.press("Ghi kill");
  assert.ok(s.lastModal().blocks[0].element.options.some((o) => o.text.text === "Name UFAY"));
});

test("one game per channel, and a cancelled game counts for nothing", async (t) => {
  const s = await start(t);
  await s.startGame();
  assert.match(text(await s.command("start")), /đang có 1 ván/);
  assert.equal((await s.startGame()).response_action, "update");
  await s.kill(ANN, BOB);
  await s.cancel();
  assert.match(text(s.message()), /Ván đã hủy/);
  assert.match(text(await s.command("leaderboard")), /No stickers yet/);
  assert.equal(await s.command("start"), null);
});

test("poke is not in the channel: the game is dropped and the person is told", async (t) => {
  const s = await start(t);
  s.failPosts(true);
  await s.startGame();
  assert.equal(s.calls.at(-1).body.channel, ADMIN);
  s.failPosts(false);
  assert.equal(await s.command("start"), null);
});

test("dropdowns show real names, and tell two people with the same name apart", async (t) => {
  const s = await start(t);
  await s.startGame([ANN, BOB, CAT, "UGONE"]);
  await s.press("Ghi kill");
  assert.deepEqual(
    s.lastModal().blocks[0].element.options.map((o) => o.text.text),
    ["Name UANN", "Sam (ubob)", "Sam (ucat)", "UGONE"]
  );
});

test("wrong setup is refused in the popup", async (t) => {
  const s = await start(t);
  assert.ok((await s.startGame([ANN])).errors.players);
});

test("reset starts from 0, history keeps the season, undo brings it back", async (t) => {
  const s = await start(t);
  await s.playFullGame();
  await s.end();
  // Season times have no milliseconds
  await new Promise((r) => setTimeout(r, 1100));
  await s.submit("reset_season", CHANNEL, {});
  await s.settle();
  assert.match(text(await s.command("leaderboard")), /No stickers yet/);
  assert.match(text(await s.command("history 1")), /UANN>  🌟 \*1\*  🔪 5  💰 \+92k/);

  const undo = s.calls
    .flatMap((c) => c.body.blocks ?? [])
    .flatMap((b) => b.elements ?? [])
    .find((b) => b.action_id === "undo_season");
  await s.interact({
    type: "block_actions",
    actions: [{ action_id: "undo_season", value: undo.value }],
    channel: { id: CHANNEL },
    response_url: "https://hooks.slack.com/respond",
  });
  await s.settle();
  assert.match(text(await s.command("leaderboard")), /UANN>  🌟 \*1\*  🔪 5  💰 \+92k/);
});

test("giving stickers by hand still works", async (t) => {
  const s = await start(t);
  await s.command("<@UANN|ann> +2");
  assert.match(text(await s.command("leaderboard")), /UANN> is the champion.*\*2\*/);
});

test("all-time kills reach a milestone", async (t) => {
  const s = await start(t);
  for (let i = 0; i < 2; i++) {
    await s.playFullGame();
    await s.end();
  }
  assert.match(text(s.calls.at(-1).body), /UANN>.*10|10.*UANN>/);
});
});
