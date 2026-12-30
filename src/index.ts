import { verifySlackRequest } from "./verify";
import { parseCommand } from "./commands";
import { getLeaderboard } from "./stickers";
import type { StickerEntry } from "./stickers";
import {
  closeSeason,
  restoreSeason,
  listActiveSeasons,
  getLatestActiveSeason,
} from "./archive";
import {
  formatLeaderboard,
  formatHelp,
  formatError,
  formatNotAllowed,
  formatEmptyBoard,
  formatEmptyBoardModal,
  formatNotAllowedModal,
  formatResetModal,
  formatSeasonClosed,
  formatSeasonClosedUndone,
  formatCannotUndo,
  formatSeasonRestored,
  formatSeasonActionFailed,
  formatHistory,
  formatSeason,
  formatSeasonTitle,
  RESET_CALLBACK_ID,
  UNDO_ACTION_ID,
} from "./formatter";
import type { ChannelMessage } from "./formatter";
import {
  handleGameButton,
  handleGameSubmission,
  openStartModal,
  statsBetween,
} from "./game-handlers";
import { formatStatsBoard } from "./game-formatter";
import { giveStickers } from "./give";
import { announce, callSlack, respondTo } from "./slack";
import type { Env, Interaction } from "./slack";

export type { Env } from "./slack";

/** People allowed to close or undo a season. Empty = nobody. */
function resetAllowedUsers(env: Env): string[] {
  return (env.RESET_ALLOWED_USERS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
}

async function handleInteraction(
  interaction: Interaction,
  env: Env,
  ctx: ExecutionContext
): Promise<Response> {
  const userId = interaction.user.id;
  const allowed = resetAllowedUsers(env);

  if (
    interaction.type === "view_submission" &&
    interaction.view?.callback_id === RESET_CALLBACK_ID
  ) {
    if (!allowed.includes(userId)) {
      return Response.json({ response_action: "update", view: formatNotAllowedModal() });
    }
    // Read again: scores may have changed while the popup was open
    const entries = await getLeaderboard(env.LEADERBOARD);
    if (entries.length === 0) {
      return Response.json({ response_action: "update", view: formatEmptyBoardModal() });
    }
    ctx.waitUntil(resetSeason(env, interaction.view.private_metadata, userId, entries));
  }

  if (interaction.type === "view_submission") {
    const response = await handleGameSubmission(interaction, env, ctx);
    if (response) {
      return response;
    }
  }

  const undo = interaction.actions?.find((action) => action.action_id === UNDO_ACTION_ID);
  if (interaction.type === "block_actions" && undo) {
    ctx.waitUntil(undoSeason(env, interaction, undo.value ?? "", allowed));
  } else if (interaction.type === "block_actions") {
    ctx.waitUntil(handleGameButton(interaction, env));
  }

  // An empty 200 closes the popup, or tells Slack the button press was received
  return new Response("", { status: 200 });
}

async function resetSeason(
  env: Env,
  channelId: string,
  userId: string,
  entries: StickerEntry[]
): Promise<void> {
  let message: ChannelMessage;
  try {
    message = formatSeasonClosed(
      await closeSeason(env.LEADERBOARD, env.ARCHIVE, userId, entries)
    );
  } catch (err) {
    console.error("Failed to close season:", err);
    message = formatSeasonActionFailed("reset");
  }
  await announce(env, channelId, userId, message);
}

async function undoSeason(
  env: Env,
  interaction: Interaction,
  closedAt: string,
  allowed: string[]
): Promise<void> {
  const userId = interaction.user.id;
  const channelId = interaction.channel?.id ?? userId;
  const respond = (body: object) => respondTo(interaction, body);

  if (!allowed.includes(userId)) {
    await respond({ replace_original: false, ...formatNotAllowed(allowed) });
    return;
  }

  let message: ChannelMessage;
  try {
    // An old announcement still has its button: only the latest season can be undone
    const season = await getLatestActiveSeason(env.ARCHIVE);
    if (!season || season.closedAt !== closedAt) {
      await respond({ replace_original: false, ...formatCannotUndo() });
      return;
    }
    const restored = await restoreSeason(env.LEADERBOARD, env.ARCHIVE, season, userId);
    message = formatSeasonRestored(restored);
    await respond({ replace_original: true, ...formatSeasonClosedUndone(restored) }).catch(
      (err) => console.error("Failed to remove the undo button:", err)
    );
  } catch (err) {
    console.error("Failed to restore season:", err);
    message = formatSeasonActionFailed("undo");
  }
  await announce(env, channelId, userId, message);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // Only accept POST requests
    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405 });
    }

    // Verify the request is from Slack
    const { valid, body } = await verifySlackRequest(
      request,
      env.SLACK_SIGNING_SECRET
    );

    if (!valid) {
      return new Response("Invalid signature", { status: 401 });
    }

    // Parse the URL-encoded body from Slack
    const params = new URLSearchParams(body);

    // Popup confirmations and button presses arrive as JSON in `payload`
    const payload = params.get("payload");
    if (payload) {
      return handleInteraction(JSON.parse(payload) as Interaction, env, ctx);
    }

    const text = params.get("text") || "";
    const channelId = params.get("channel_id") || "";
    const userId = params.get("user_id") || "";

    // Parse the command
    const command = parseCommand(text);

    let responseBody;

    switch (command.action) {
      case "give": {
        await giveStickers(env, channelId, command.targetUserId, command.amount);

        // Return empty 200 to suppress the slash command text
        return new Response("", { status: 200 });
      }

      case "start": {
        responseBody = await openStartModal(env, channelId, params.get("trigger_id") || "");
        if (!responseBody) {
          return new Response("", { status: 200 });
        }
        break;
      }

      case "leaderboard": {
        const [entries, lastSeason] = await Promise.all([
          getLeaderboard(env.LEADERBOARD),
          getLatestActiveSeason(env.ARCHIVE),
        ]);
        const stats = await statsBetween(env, lastSeason?.closedAt);
        responseBody =
          stats.games > 0
            ? formatStatsBoard("🏆 *Leaderboard*", entries, stats)
            : formatLeaderboard(entries);
        break;
      }

      case "reset": {
        const allowed = resetAllowedUsers(env);
        if (!allowed.includes(userId)) {
          responseBody = formatNotAllowed(allowed);
          break;
        }

        const entries = await getLeaderboard(env.LEADERBOARD);
        if (entries.length === 0) {
          responseBody = formatEmptyBoard();
          break;
        }

        // Nothing is changed until the popup is confirmed (see handleInteraction)
        const opened = await callSlack(env, "views.open", {
          trigger_id: params.get("trigger_id") || "",
          view: formatResetModal(entries, channelId),
        });
        if (!opened) {
          responseBody = formatError(
            "Could not open the popup. Nothing was changed, please try `/poke reset` again."
          );
          break;
        }

        return new Response("", { status: 200 });
      }

      case "history": {
        if (command.season === undefined) {
          responseBody = formatHistory(await listActiveSeasons(env.ARCHIVE));
          break;
        }

        const seasons = await listActiveSeasons(env.ARCHIVE);
        const season = seasons.find((item) => item.number === command.season);
        if (!season) {
          responseBody = formatError(
            `Season #${command.season} not found. Use \`/poke history\` to list seasons.`
          );
          break;
        }
        const previous = seasons.find((item) => item.number === season.number - 1);
        const stats = await statsBetween(env, previous?.closedAt, season.closedAt);
        responseBody =
          stats.games > 0
            ? formatStatsBoard(formatSeasonTitle(season), season.entries, stats)
            : formatSeason(season);
        break;
      }

      case "help": {
        responseBody = formatHelp();
        break;
      }

      case "error": {
        responseBody = formatError(command.message);
        break;
      }
    }

    return new Response(JSON.stringify(responseBody), {
      headers: { "Content-Type": "application/json" },
    });
  },
};
