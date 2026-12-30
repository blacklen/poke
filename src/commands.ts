export type Command =
  | { action: "give"; targetUserId: string; targetUsername: string; amount: number }
  | { action: "leaderboard" }
  | { action: "help" }
  | { action: "start" }
  | { action: "reset" }
  | { action: "history"; season?: number } // "history" | "history <n>"
  | { action: "error"; message: string };

/**
 * Parse the text portion of a /poke slash command.
 *
 * Expected formats:
 *   /poke @user +1
 *   /poke @user -3
 *   /poke start
 *   /poke leaderboard
 *   /poke help
 *   /poke reset
 *   /poke history
 *   /poke history <season number>
 *
 * Slack encodes user mentions as <@U12345|display_name> or <@U12345>
 */
export function parseCommand(text: string): Command {
  const trimmed = text.trim();

  if (!trimmed || trimmed === "help") {
    return { action: "help" };
  }

  if (trimmed === "leaderboard") {
    return { action: "leaderboard" };
  }

  if (trimmed.toLowerCase() === "start") {
    return { action: "start" };
  }

  const tokens = trimmed.toLowerCase().split(/\s+/);

  if (tokens[0] === "reset") {
    if (tokens.length === 1) {
      return { action: "reset" };
    }
    return {
      action: "error",
      message:
        "Invalid format. Use `/poke reset` to close the season: a popup asks you to confirm. To undo, press the *Hoàn tác* button under the announcement.",
    };
  }

  if (tokens[0] === "history") {
    if (tokens.length === 1) {
      return { action: "history" };
    }
    if (tokens.length === 2 && /^\d+$/.test(tokens[1])) {
      const season = parseInt(tokens[1], 10);
      if (Number.isSafeInteger(season) && season > 0) {
        return { action: "history", season };
      }
    }
    return {
      action: "error",
      message:
        "Invalid format. Use:\n• `/poke history` to list closed seasons\n• `/poke history <n>` to see the board of season n (a positive number)",
    };
  }

  // Match Slack-encoded mention: <@U12345|display> +3  or  <@U12345> -1
  const encodedMatch = trimmed.match(
    /^<@([UW][A-Z0-9]+)\|?([^>]*)>\s*([+-]\d+)>?$/i
  );
  // Match plain mention: @username +3
  const plainMatch = trimmed.match(/^@([A-Za-z0-9._-]+)\s*([+-]\d+)$/);

  const match = encodedMatch ?? plainMatch;

  console.log("Parsed command:", { text, match });

  if (!match) {
    return {
      action: "error",
      message:
        "Invalid format. Use:\n• `/poke start` to start a game\n• `/poke @user +1` to give 🌟\n• `/poke @user -1` to remove 🌟\n• `/poke leaderboard` to see rankings\n• `/poke reset` to close the season and reset the board\n• `/poke history` / `/poke history <n>` to see closed seasons",
    };
  }

  const targetUserId = match[1];
  const targetUsername = match[2] || match[1];
  const amount = parseInt(encodedMatch ? match[3] : match[2], 10);

  if (amount === 0) {
    return { action: "error", message: "Amount must be non-zero!" };
  }

  return { action: "give", targetUserId, targetUsername, amount };
}
