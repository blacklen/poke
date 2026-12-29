export type Command =
  | { action: "give"; targetUserId: string; targetUsername: string; amount: number }
  | { action: "leaderboard" }
  | { action: "help" }
  | { action: "reset"; confirm: boolean } // "reset" | "reset confirm"
  | { action: "undo"; confirm: boolean } // "reset undo" | "reset undo confirm"
  | { action: "history"; season?: number } // "history" | "history <n>"
  | { action: "error"; message: string };

/**
 * Parse the text portion of a /poke slash command.
 *
 * Expected formats:
 *   /poke @user +1
 *   /poke @user -3
 *   /poke leaderboard
 *   /poke help
 *   /poke reset
 *   /poke reset confirm
 *   /poke reset undo
 *   /poke reset undo confirm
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

  const tokens = trimmed.toLowerCase().split(/\s+/);

  if (tokens[0] === "reset") {
    if (tokens.length === 1) {
      return { action: "reset", confirm: false };
    }
    if (tokens.length === 2 && tokens[1] === "confirm") {
      return { action: "reset", confirm: true };
    }
    if (tokens[1] === "undo") {
      if (tokens.length === 2) {
        return { action: "undo", confirm: false };
      }
      if (tokens.length === 3 && tokens[2] === "confirm") {
        return { action: "undo", confirm: true };
      }
    }
    return {
      action: "error",
      message:
        "Invalid format. Use:\n• `/poke reset` to preview closing the season\n• `/poke reset confirm` to close the season and reset the board\n• `/poke reset undo` to preview restoring the last closed season\n• `/poke reset undo confirm` to restore it",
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
        "Invalid format. Use:\n• `/poke @user +1` to give 🌟\n• `/poke @user -1` to remove 🌟\n• `/poke leaderboard` to see rankings\n• `/poke reset` / `/poke reset confirm` to close the season and reset the board\n• `/poke reset undo` / `/poke reset undo confirm` to restore the last closed season\n• `/poke history` / `/poke history <n>` to see closed seasons",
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
