import { verifySlackRequest } from "./verify";
import { parseCommand } from "./commands";
import { updateStickers, getLeaderboard } from "./stickers";
import type { StickerEntry } from "./stickers";
import {
  closeSeason,
  restoreSeason,
  listActiveSeasons,
  getLatestActiveSeason,
  getSeasonByNumber,
} from "./archive";
import {
  formatLeaderboard,
  formatHelp,
  formatError,
  formatNotAllowed,
  formatCongratsMessage,
  formatSurpassMessage,
  formatTieMessage,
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
  RESET_CALLBACK_ID,
  UNDO_ACTION_ID,
} from "./formatter";
import type { ChannelMessage } from "./formatter";

export interface Env {
  LEADERBOARD: KVNamespace;
  ARCHIVE: KVNamespace;
  SLACK_SIGNING_SECRET: string;
  SLACK_BOT_TOKEN: string;
  RESET_ALLOWED_USERS?: string; // Slack user IDs, comma-separated
}

/** People allowed to close or undo a season. Empty = nobody. */
function resetAllowedUsers(env: Env): string[] {
  return (env.RESET_ALLOWED_USERS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
}

/** Call a Slack Web API method. Slack reports errors as HTTP 200 with `ok: false`. */
async function callSlack(env: Env, method: string, payload: object): Promise<boolean> {
  const response = await fetch(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      Authorization: `Bearer ${env.SLACK_BOT_TOKEN}`,
    },
    body: JSON.stringify(payload),
  });
  const result = (await response.json()) as { ok: boolean; error?: string };
  if (!result.ok) {
    console.error(`Slack ${method} failed:`, result.error);
  }
  return result.ok;
}

/**
 * Post to the channel. If the bot cannot post there (not a member), send it to the person directly:
 * the announcement carries the only undo button, so it must not get lost.
 */
async function announce(
  env: Env,
  channelId: string,
  userId: string,
  message: ChannelMessage
): Promise<void> {
  if (!(await callSlack(env, "chat.postMessage", { channel: channelId, ...message }))) {
    await callSlack(env, "chat.postMessage", { channel: userId, ...message });
  }
}

/** The parts we use of what Slack sends when someone confirms the popup or presses a button. */
interface Interaction {
  type: string;
  user: { id: string };
  view?: { callback_id: string; private_metadata: string };
  actions?: { action_id: string; value?: string }[];
  channel?: { id: string };
  response_url?: string;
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

  const undo = interaction.actions?.find((action) => action.action_id === UNDO_ACTION_ID);
  if (interaction.type === "block_actions" && undo) {
    ctx.waitUntil(undoSeason(env, interaction, undo.value ?? "", allowed));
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
  const respond = async (body: object): Promise<void> => {
    if (interaction.response_url) {
      await fetch(interaction.response_url, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify(body),
      });
    }
  };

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

    const postMessage = (message: { text: string; blocks?: object[] }) =>
      fetch("https://slack.com/api/chat.postMessage", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${env.SLACK_BOT_TOKEN}`,
        },
        body: JSON.stringify({ channel: channelId, ...message }),
      });

    let responseBody;

    switch (command.action) {
      case "give": {
        // Snapshot leaderboard before update to detect surpassing
        const oldLeaderboard = await getLeaderboard(env.LEADERBOARD);
        const oldRank = oldLeaderboard.findIndex((e) => e.userId === command.targetUserId);
        const oldTotal = oldRank === -1 ? 0 : oldLeaderboard[oldRank].count;

        const newTotal = await updateStickers(
          env.LEADERBOARD,
          command.targetUserId,
          command.amount
        );

        // Get leaderboard to find recipient's new rank
        const leaderboard = await getLeaderboard(env.LEADERBOARD);
        const idx = leaderboard.findIndex((e) => e.userId === command.targetUserId);
        // First sticker: KV is eventually consistent, so the just-written key
        // may not be in the list yet. Fall back to ranking by count comparison.
        const rank =
          idx === -1
            ? leaderboard.filter((e) => e.count > newTotal).length + 1
            : idx + 1;

        // Gather all applicable messages, then send them as a single post
        // so multiple triggers (e.g. reaching #1 while dethroning the
        // previous champion) don't show up as separate spammy messages.
        const messages = [
          formatCongratsMessage({
            userId: command.targetUserId,
            newTotal,
            oldTotal,
            rank,
            amount: command.amount,
          }),
        ];

        // Detect and announce surpassing or tying (only when giving stickers)
        if (command.amount > 0) {
          const newRank = rank - 1; // 0-indexed
          const oldRankIdx = oldRank === -1 ? oldLeaderboard.length : oldRank;
          const candidates = oldLeaderboard.slice(newRank, oldRankIdx).filter(
            (e) => e.userId !== command.targetUserId
          );

          const surpassed = candidates.filter((e) => e.count < newTotal);
          const tied = leaderboard.filter(
            (e) => e.userId !== command.targetUserId && e.count === newTotal
          );

          if (surpassed.length > 0) {
            const dethronedChampion =
              oldLeaderboard.length > 0 &&
              surpassed.some((e) => e.userId === oldLeaderboard[0].userId);
            messages.push(
              formatSurpassMessage(
                command.targetUserId,
                surpassed.map((e) => e.userId),
                dethronedChampion
              )
            );
          } else if (tied.length > 0) {
            messages.push(
              formatTieMessage(
                command.targetUserId,
                tied.map((e) => e.userId),
                newTotal,
                rank
              )
            );
          }
        }

        // Stack every message's text on its own line in one section block,
        // then append a single gif at the end (the last/most specific one,
        // e.g. dethrone over plain champion) so we never end up with a gif
        // sandwiched between texts or repeated.
        const combinedText = messages.map((m) => m.text).join("\n\n");
        const textBlock = {
          type: "section" as const,
          text: { type: "mrkdwn", text: combinedText },
        };
        const gifBlocks = messages.flatMap(
          (m) => m.blocks?.filter((b) => b.type === "image") ?? []
        );
        const lastGif = gifBlocks[gifBlocks.length - 1];

        await postMessage({
          text: combinedText,
          blocks: lastGif ? [textBlock, lastGif] : [textBlock],
        });

        // Return empty 200 to suppress the slash command text
        return new Response("", { status: 200 });
      }

      case "leaderboard": {
        const entries = await getLeaderboard(env.LEADERBOARD);
        responseBody = formatLeaderboard(entries);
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

        const season = await getSeasonByNumber(env.ARCHIVE, command.season);
        responseBody = season
          ? formatSeason(season)
          : formatError(
              `Season #${command.season} not found. Use \`/poke history\` to list seasons.`
            );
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
