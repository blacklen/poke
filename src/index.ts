import { verifySlackRequest } from "./verify";
import { parseCommand } from "./commands";
import { updateStickers, getLeaderboard } from "./stickers";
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
  formatResetPreview,
  formatUndoPreview,
  formatSeasonClosed,
  formatSeasonRestored,
  formatSeasonActionFailed,
  formatHistory,
  formatSeason,
} from "./formatter";

export interface Env {
  LEADERBOARD: KVNamespace;
  ARCHIVE: KVNamespace;
  SLACK_SIGNING_SECRET: string;
  SLACK_BOT_TOKEN: string;
  RESET_ALLOWED_USERS?: string; // Slack user IDs, comma-separated
}

/** People allowed to run `reset confirm` and `reset undo confirm`. Empty = nobody. */
function resetAllowedUsers(env: Env): string[] {
  return (env.RESET_ALLOWED_USERS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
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

    // Closing or undoing a season changes everyone's scores: allowed people only
    if (
      (command.action === "reset" || command.action === "undo") &&
      command.confirm
    ) {
      const allowed = resetAllowedUsers(env);
      if (!allowed.includes(userId)) {
        return Response.json(formatNotAllowed(allowed));
      }
    }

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
        const entries = await getLeaderboard(env.LEADERBOARD);

        // Preview only, or nothing to close: no writes
        if (!command.confirm || entries.length === 0) {
          responseBody = formatResetPreview(entries);
          break;
        }

        ctx.waitUntil(
          (async () => {
            try {
              const season = await closeSeason(
                env.LEADERBOARD,
                env.ARCHIVE,
                userId,
                entries
              );
              await postMessage(formatSeasonClosed(season));
            } catch (err) {
              console.error("Failed to close season:", err);
              await postMessage(formatSeasonActionFailed("reset"));
            }
          })()
        );

        // Return empty 200 to suppress the slash command text
        return new Response("", { status: 200 });
      }

      case "undo": {
        const season = await getLatestActiveSeason(env.ARCHIVE);

        // Preview only, or nothing to undo: no writes
        if (!command.confirm || !season) {
          responseBody = formatUndoPreview(season);
          break;
        }

        ctx.waitUntil(
          (async () => {
            try {
              const restored = await restoreSeason(
                env.LEADERBOARD,
                env.ARCHIVE,
                season,
                userId
              );
              await postMessage(formatSeasonRestored(restored));
            } catch (err) {
              console.error("Failed to restore season:", err);
              await postMessage(formatSeasonActionFailed("undo"));
            }
          })()
        );

        // Return empty 200 to suppress the slash command text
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
