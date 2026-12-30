import { MAX_PLAYERS, STICKER_MAX_LIVES, checkSetup, gameResult, killMilestone, seasonStats } from "./game";
import type { GameEvent, PlayerResult, SeasonStats } from "./game";
import {
  cancelGame,
  createGame,
  finishGame,
  getGame,
  getRunningGame,
  listFinishedGames,
  recentPlayers,
  saveGame,
  setMessageTs,
} from "./games-db";
import type { Game, GameData } from "./games-db";
import {
  ADD_CALLBACK_ID,
  CANCEL_ACTION_ID,
  CANCEL_CALLBACK_ID,
  EDIT_CALLBACK_ID,
  END_CALLBACK_ID,
  FIELD,
  GAME_CHANGED,
  GAME_GONE,
  KILL_ACTION_ID,
  KILL_CALLBACK_ID,
  MENU_ACTION_ID,
  REBUY_ACTION_ID,
  REBUY_CALLBACK_ID,
  SETUP_ERRORS,
  START_CALLBACK_ID,
  editBlockId,
  formatAddModal,
  formatCancelModal,
  formatEditModal,
  formatEndModal,
  formatGame,
  formatGameAlreadyRunning,
  formatGameNoticeModal,
  formatGameSummary,
  formatKillMilestones,
  formatKillModal,
  formatRebuyModal,
  formatStartModal,
} from "./game-formatter";
import type { EditMode } from "./game-formatter";
import { formatError } from "./formatter";
import { giveStickers } from "./give";
import { callSlack, getUserNames, respondTo, slackApi } from "./slack";
import type { Env, InputValue, Interaction } from "./slack";

/** `/poke start`: open the setup popup. Returns what to answer, or null when the popup is open. */
export async function openStartModal(
  env: Env,
  channelId: string,
  triggerId: string
): Promise<object | null> {
  const running = await getRunningGame(env.GAMES, channelId);
  if (running) {
    return formatGameAlreadyRunning(running);
  }
  const opened = await callSlack(env, "views.open", {
    trigger_id: triggerId,
    view: formatStartModal(channelId, await recentPlayers(env.GAMES, channelId, MAX_PLAYERS)),
  });
  return opened ? null : formatError("Chưa mở được popup, gõ lại `/poke start` nhé.");
}

const fieldError = ({ field, text }: { field: string; text: string }): Response =>
  Response.json({ response_action: "errors", errors: { [field]: text } });
const notice = (text: string): Response =>
  Response.json({ response_action: "update", view: formatGameNoticeModal(text) });

/**
 * Change a running game. `change` gets the game as it is now and returns what to save, or an answer
 * to show instead. If someone else saves at the same moment, it runs again on the newer game.
 */
async function changeGame(
  env: Env,
  ctx: ExecutionContext,
  gameId: number,
  change: (game: Game) => Partial<GameData> | Response
): Promise<Response> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const game = await getGame(env.GAMES, gameId);
    if (!game || game.status !== "playing") return notice(GAME_GONE);
    const changes = change(game);
    if (changes instanceof Response) return changes;
    if (await saveGame(env.GAMES, game, changes)) {
      ctx.waitUntil(refreshGame(env, game.id));
      return new Response("", { status: 200 });
    }
  }
  return notice(GAME_CHANGED);
}

/** A popup was confirmed. Returns null if it is not one of ours. */
export async function handleGameSubmission(
  interaction: Interaction,
  env: Env,
  ctx: ExecutionContext
): Promise<Response | null> {
  const view = interaction.view!;
  const values = view.state?.values ?? {};
  const field = (name: string, blockId = name): InputValue => values[blockId]?.[name] ?? {};
  const picked = (name: string, blockId = name) => field(name, blockId).selected_option?.value ?? "";
  const pickedPlayers = () => [
    ...new Set([
      ...Object.values(values).flatMap((block) =>
        (block[FIELD.regulars]?.selected_options ?? []).map((o) => o.value)
      ),
      ...(field(FIELD.players).selected_users ?? []),
    ]),
  ];
  const userId = interaction.user.id;
  const [gameId, version] = view.private_metadata.split(":").map(Number);
  const selfKill = (events: GameEvent[]) =>
    events.some((e) => e.type === "kill" && e.killer === e.player);
  const SELF_KILL = "Một người không thể tự hạ mình.";

  switch (view.callback_id) {
    case START_CALLBACK_ID: {
      const money = (name: string) => {
        const value = field(name).value;
        return value ? Number(value) : NaN;
      };
      const setup = {
        players: pickedPlayers(),
        lifePrice: money(FIELD.lifePrice),
        killReward: money(FIELD.killReward),
      };
      const problem = checkSetup(setup);
      if (problem) return fieldError(SETUP_ERRORS[problem]);
      const newId = await createGame(env.GAMES, view.private_metadata, userId, setup);
      if (newId === null) {
        return notice("⚠️ Channel này vừa có người bắt đầu 1 ván khác rồi.");
      }
      ctx.waitUntil(postGame(env, newId, userId));
      return new Response("", { status: 200 });
    }

    case KILL_CALLBACK_ID: {
      const added: GameEvent[] = (field(FIELD.dead).selected_options ?? []).map(({ value }) => ({
        type: "kill",
        killer: picked(FIELD.killer),
        player: value,
      }));
      if (selfKill(added)) return fieldError({ field: FIELD.dead, text: SELF_KILL });
      return changeGame(env, ctx, gameId, (game) => ({ events: [...game.events, ...added] }));
    }

    case REBUY_CALLBACK_ID: {
      const player = picked(FIELD.buyer);
      return changeGame(env, ctx, gameId, (game) => ({
        events: [...game.events, { type: "rebuy", player }],
      }));
    }

    case EDIT_CALLBACK_ID: {
      const line = Number(picked(FIELD.line));
      const remove = picked(FIELD.mode) === "remove";
      const person = (name: string) => picked(name, editBlockId(name, line));
      return changeGame(env, ctx, gameId, (game) => {
        // Lines may have moved since the popup was opened
        if (game.version !== version) return notice(GAME_CHANGED);
        const next: GameEvent =
          game.events[line].type === "rebuy"
            ? { type: "rebuy", player: person(FIELD.buyer) }
            : { type: "kill", killer: person(FIELD.killer), player: person(FIELD.dead) };
        // Confirmed before the fields of the new line were drawn
        if (!remove && (!next.player || (next.type === "kill" && !next.killer))) {
          return fieldError({ field: FIELD.line, text: "Chọn lại dòng này rồi điền đủ người nhé." });
        }
        if (!remove && selfKill([next])) return fieldError({ field: FIELD.line, text: SELF_KILL });
        return {
          events: game.events.flatMap((e, i) => (i !== line ? [e] : remove ? [] : [next])),
        };
      });
    }

    case ADD_CALLBACK_ID: {
      const added = pickedPlayers();
      const names = await getUserNames(env, added);
      return changeGame(env, ctx, gameId, (game) => {
        const players = [...new Set([...game.setup.players, ...added])];
        const setup = { ...game.setup, players };
        const problem = checkSetup(setup);
        return problem
          ? fieldError(SETUP_ERRORS[problem])
          : { setup, names: { ...game.names, ...names } };
      });
    }

    case END_CALLBACK_ID: {
      const runnerUp = picked(FIELD.runnerUp);
      const game = await getGame(env.GAMES, gameId);
      if (!game || game.status !== "playing") return notice(GAME_GONE);
      const result = gameResult(game.setup, game.events, runnerUp);
      // End exactly what the person saw in the popup
      if (!result || game.version !== version || !(await finishGame(env.GAMES, game, runnerUp))) {
        return notice(GAME_CHANGED);
      }
      ctx.waitUntil(closeGame(env, game, result));
      return new Response("", { status: 200 });
    }

    case CANCEL_CALLBACK_ID: {
      if (!(await cancelGame(env.GAMES, gameId))) return notice(GAME_GONE);
      ctx.waitUntil(refreshGame(env, gameId));
      return new Response("", { status: 200 });
    }

    default:
      return null;
  }
}

/** Another line or mode was picked in the edit popup: draw the matching fields. */
async function redrawEditModal(interaction: Interaction, env: Env): Promise<void> {
  const view = interaction.view!;
  const [gameId, version] = view.private_metadata.split(":").map(Number);
  const picked = (name: string) => view.state?.values[name]?.[name]?.selected_option?.value;
  const game = await getGame(env.GAMES, gameId);
  const current = game?.status === "playing" && game.version === version;
  await callSlack(env, "views.update", {
    view_id: view.id,
    view: current
      ? formatEditModal(game, Number(picked(FIELD.line)), picked(FIELD.mode) as EditMode)
      : formatGameNoticeModal(GAME_CHANGED),
  });
}

/** A button or menu was used. Every one of ours opens a popup. */
export async function handleGameButton(interaction: Interaction, env: Env): Promise<void> {
  if (interaction.view) {
    if (interaction.view.callback_id === EDIT_CALLBACK_ID) await redrawEditModal(interaction, env);
    return;
  }

  const action = interaction.actions?.[0];
  const [choice, id] =
    action?.action_id === MENU_ACTION_ID
      ? (action.selected_option?.value ?? "").split(":")
      : [action?.action_id, action?.value];
  const popups: Record<string, (game: Game) => object | Promise<object>> = {
    [KILL_ACTION_ID]: formatKillModal,
    [REBUY_ACTION_ID]: formatRebuyModal,
    [CANCEL_ACTION_ID]: formatCancelModal,
    cancel: formatCancelModal,
    end: formatEndModal,
    edit: (game) =>
      game.events.length > 0
        ? formatEditModal(game)
        : formatGameNoticeModal("Chưa có dòng nào để sửa."),
    add: async (game) =>
      formatAddModal(game, await recentPlayers(env.GAMES, game.channelId, MAX_PLAYERS)),
  };
  const popup = popups[choice ?? ""];
  if (!popup) return;

  const tell = (text: string) =>
    respondTo(interaction, { replace_original: false, response_type: "ephemeral", text });
  const game = await getGame(env.GAMES, Number(id));
  if (!game || game.status !== "playing") {
    await tell(GAME_GONE);
    return;
  }
  const view = await popup(game);
  if (!(await callSlack(env, "views.open", { trigger_id: interaction.trigger_id, view }))) {
    await tell("⚠️ Chưa mở được popup, bấm lại nhé.");
  }
}

async function postGame(env: Env, gameId: number, userId: string): Promise<void> {
  const game = (await getGame(env.GAMES, gameId))!;
  // Before posting: the popups need the names as soon as the buttons are there
  await saveGame(env.GAMES, game, { names: await getUserNames(env, game.setup.players) });
  const posted = await slackApi(env, "chat.postMessage", {
    channel: game.channelId,
    ...formatGame((await getGame(env.GAMES, gameId))!),
  });
  if (posted.ok && posted.ts) {
    await setMessageTs(env.GAMES, gameId, posted.ts);
    return;
  }
  // Nobody can see the game, so nobody could end it
  await cancelGame(env.GAMES, gameId);
  await callSlack(env, "chat.postMessage", {
    channel: userId,
    text: "⚠️ Poke chưa đăng được ván vào channel đó. Hãy mời poke vào channel rồi gõ lại `/poke start`.",
  });
}

/** Redraw the game's message from what is stored. */
async function refreshGame(env: Env, gameId: number): Promise<void> {
  const game = await getGame(env.GAMES, gameId);
  if (game?.messageTs) {
    await callSlack(env, "chat.update", {
      channel: game.channelId,
      ts: game.messageTs,
      ...formatGame(game),
    });
  }
}

/** Everything that happens once a game is marked finished. One failure must not stop the rest. */
async function closeGame(env: Env, game: Game, result: PlayerResult[]): Promise<void> {
  const step = async (name: string, run: () => Promise<unknown>): Promise<void> => {
    try {
      await run();
    } catch (err) {
      console.error(`Game ${game.id}: ${name} failed:`, err);
    }
  };

  await step("update message", () => refreshGame(env, game.id));
  await step("summary", () =>
    callSlack(env, "chat.postMessage", {
      channel: game.channelId,
      thread_ts: game.messageTs,
      ...formatGameSummary(game, result),
    })
  );

  const { userId: winner, lives } = result[0];
  if (lives <= STICKER_MAX_LIVES) {
    try {
      await giveStickers(env, game.channelId, winner, 1);
    } catch (err) {
      console.error(`Game ${game.id}: sticker failed:`, err);
      await step("sticker warning", () =>
        callSlack(env, "chat.postMessage", {
          channel: game.channelId,
          text: `⚠️ Có thể chưa cộng được sticker cho <@${winner}>. Xem \`/poke leaderboard\`, nếu thiếu thì gõ \`/poke @tên +1\`.`,
        })
      );
    }
  }

  await step("milestones", async () => {
    // Kills of all seasons, this game included
    const all = seasonStats(await listFinishedGames(env.GAMES));
    const reached = result.flatMap(({ userId, kills }) => {
      const total = all.players.find((p) => p.userId === userId)?.kills ?? 0;
      const milestone = killMilestone(total - kills, total);
      return milestone ? [{ userId, kills: milestone }] : [];
    });
    if (reached.length > 0) {
      await callSlack(env, "chat.postMessage", {
        channel: game.channelId,
        ...formatKillMilestones(reached),
      });
    }
  });
}

/**
 * Stats of the games finished between two season closings ("YYYY-MM-DDTHH:mm:ss+07:00").
 * Nothing is stored per season, so resetting or undoing a season needs no extra work here.
 */
export async function statsBetween(
  env: Env,
  after: string | undefined,
  until?: string
): Promise<SeasonStats> {
  return seasonStats(
    await listFinishedGames(
      env.GAMES,
      after ? Date.parse(after) : undefined,
      until ? Date.parse(until) : undefined
    )
  );
}
