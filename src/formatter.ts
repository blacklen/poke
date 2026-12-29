import type { Season } from "./archive";
import type { StickerEntry } from "./stickers";
import templates from "./templates.json";

const MEDALS = ["🥇", "🥈", "🥉"];

/**
 * Build the ranking rows (tied users grouped, medals, track) for a non-empty, pre-sorted list.
 */
function buildRankingLines(entries: StickerEntry[]): string[] {
  const TRACK_LEN = 20;
  const max = entries[0].count;

  // Group tied users into single rows
  const groups: { count: number; userIds: string[] }[] = [];
  for (const entry of entries) {
    const last = groups[groups.length - 1];
    if (last && last.count === entry.count) {
      last.userIds.push(entry.userId);
    } else {
      groups.push({ count: entry.count, userIds: [entry.userId] });
    }
  }

  const lines: string[] = [];
  let position = 0;
  for (const group of groups) {
    const medal = MEDALS[position] || `${position + 1}.`;
    const names = group.userIds.map((id) => `<@${id}>`).join(" - ");
    if (position === 0) {
      const suffix = group.userIds.length > 1 ? "are co-champions 👑👑" : "is the champion 👑";
      lines.push(`🥇 ${names} ${suffix} with *${group.count}* stickers!`);
    } else {
      const filled = Math.round((group.count / max) * TRACK_LEN);
      const track = "—".repeat(filled) + "🏃";
      lines.push(`${medal} ${names} ${track} *${group.count}*`);
    }
    position += group.userIds.length;
  }

  return lines;
}

/**
 * Format the leaderboard display.
 */
export function formatLeaderboard(entries: StickerEntry[]): SlackResponse {
  if (entries.length === 0) {
    return {
      response_type: "ephemeral",
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: "🏆 *Sticker Leaderboard*\n\n_No stickers yet! Use `/poke @user +1` to get started._",
          },
        },
      ],
    };
  }

  const lines = buildRankingLines(entries);

  return {
    response_type: "ephemeral",
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `🏆 *Sticker Leaderboard*\n\n${lines.join("\n")}`,
        },
      },
    ],
  };
}

/**
 * Format help text.
 */
export function formatHelp(): SlackResponse {
  return {
    response_type: "ephemeral",
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: [
            "🃏 *Poker Stickers* — Commands:",
            "",
            "• `/poke @user +1` — Give stickers 🌟",
            "• `/poke @user -1` — Remove stickers",
            "• `/poke leaderboard` — View rankings 🏆",
            "• `/poke reset` — Preview closing the season",
            "• `/poke reset confirm` — Close the season and reset the board",
            "• `/poke reset undo` — Preview undoing the last reset",
            "• `/poke reset undo confirm` — Undo the last reset (adds its points back)",
            "• `/poke history` — List past seasons",
            "• `/poke history <n>` — View the full board of season n",
            "• `/poke help` — Show this message",
          ].join("\n"),
        },
      },
    ],
  };
}

/**
 * Format error message (only visible to the user who triggered it).
 */
export function formatError(message: string): SlackResponse {
  return {
    response_type: "ephemeral",
    blocks: [
      {
        type: "section",
        text: { type: "mrkdwn", text: `⚠️ ${message}` },
      },
    ],
  };
}

/**
 * Shown only to someone who tries to close or undo a season without permission.
 */
export function formatNotAllowed(allowed: string[]): SlackResponse {
  if (allowed.length === 0) {
    return formatError("Nobody is allowed to reset the board yet. Nothing was changed.");
  }
  const names = allowed.map((id) => `<@${id}>`).join(", ");
  return formatError(`Only ${names} can reset the board or undo a reset. Nothing was changed.`);
}

function pick<T>(pool: T[]): T {
  return pool[Math.floor(Math.random() * pool.length)];
}

function interpolate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (m, key) => vars[key] ?? m);
}

function gifBlock(gifs: string[]): MessageBlock {
  return {
    type: "image",
    image_url: pick(gifs),
    alt_text: "chúc mừng!",
  };
}

export interface ChannelMessage {
  text: string;
  blocks?: MessageBlock[];
}

export interface CongratsContext {
  userId: string;
  newTotal: number;
  oldTotal: number;
  rank: number;
  amount: number;
}

export function formatCongratsMessage(ctx: CongratsContext): ChannelMessage {
  const { firstJoin, champion, milestone, bigDrop, regular } = templates.congrats;

  let pool: { templates: string[]; gifs: string[] } = regular;
  if (ctx.oldTotal === 0 && ctx.newTotal > 0) {
    pool = firstJoin;
  } else if (ctx.rank === 1) {
    pool = champion;
  } else if (
    milestone.thresholds.some((m) => ctx.oldTotal < m && ctx.newTotal >= m)
  ) {
    pool = milestone;
  } else if (ctx.amount >= bigDrop.minAmount) {
    pool = bigDrop;
  }

  const text = interpolate(pick(pool.templates), {
    user: `<@${ctx.userId}>`,
    total: ctx.newTotal.toString(),
    amount: ctx.amount.toString(),
    rank: ctx.rank.toString(),
  });

  return {
    text,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text } },
      gifBlock(pool.gifs),
    ],
  };
}

export function formatTieMessage(
  userId: string,
  tiedIds: string[],
  total: number,
  rank: number
): ChannelMessage {
  const pool = tiedIds.length > 1 ? templates.tie.multi : templates.tie.regular;
  const text = interpolate(pick(pool.templates), {
    user: `<@${userId}>`,
    tied: tiedIds.map((id) => `<@${id}>`).join(", "),
    total: total.toString(),
    rank: rank.toString(),
  });
  return { text };
}

export function formatSurpassMessage(
  surpasserId: string,
  surpassedIds: string[],
  dethronedChampion: boolean
): ChannelMessage {
  const { dethrone, multi, regular } = templates.surpass;
  const pool = dethronedChampion ? dethrone : surpassedIds.length > 1 ? multi : regular;

  const text = interpolate(pick(pool.templates), {
    surpasser: `<@${surpasserId}>`,
    surpassed: surpassedIds.map((id) => `<@${id}>`).join(", "),
  });

  if (dethronedChampion) {
    return {
      text,
      blocks: [
        { type: "section", text: { type: "mrkdwn", text } },
        gifBlock(dethrone.gifs),
      ],
    };
  }
  return { text };
}

function ephemeral(text: string): SlackResponse {
  return {
    response_type: "ephemeral",
    blocks: [{ type: "section", text: { type: "mrkdwn", text } }],
  };
}

function channelMessage(text: string): ChannelMessage {
  return {
    text,
    blocks: [{ type: "section", text: { type: "mrkdwn", text } }],
  };
}

/** "YYYY-MM-DDTHH:mm:ss+07:00" -> "dd/MM/yyyy" */
function formatSeasonDate(closedAt: string): string {
  const [year, month, day] = closedAt.slice(0, 10).split("-");
  return `${day}/${month}/${year}`;
}

function topThreeLines(entries: StickerEntry[]): string[] {
  return entries
    .slice(0, 3)
    .map((entry, i) => `${MEDALS[i]} <@${entry.userId}> — *${entry.count}*`);
}

function championNames(entries: StickerEntry[]): string {
  return entries
    .filter((entry) => entry.count === entries[0].count)
    .map((entry) => `<@${entry.userId}>`)
    .join(" - ");
}

/**
 * Preview of closing the season (ephemeral).
 */
export function formatResetPreview(entries: StickerEntry[]): SlackResponse {
  if (entries.length === 0) {
    return ephemeral("🏁 *Close season*\n\n_The board is empty, there is nothing to close._");
  }

  return ephemeral(
    [
      "🏁 *Close season*",
      "",
      `${entries.length} people are on the board. Top 3:`,
      ...topThreeLines(entries),
      "",
      "Type `/poke reset confirm` to close the season and clear the board.",
    ].join("\n")
  );
}

/**
 * Preview of undoing the latest closed season (ephemeral).
 */
export function formatUndoPreview(season: Season | null): SlackResponse {
  if (!season) {
    return ephemeral("↩️ *Undo reset*\n\n_There is no closed season to undo._");
  }

  return ephemeral(
    [
      "↩️ *Undo reset*",
      "",
      `Season #${season.number} — ended ${formatSeasonDate(season.closedAt)}, closed by <@${season.closedBy}>. Top 3:`,
      ...topThreeLines(season.entries),
      "",
      "Its points will be *added* back to the current board. Points a failed reset left there are not added twice.",
      "If you just reset, wait about a minute before undoing.",
      "Type `/poke reset undo confirm` to undo.",
    ].join("\n")
  );
}

/**
 * Channel announcement after closing a season (Vietnamese).
 */
export function formatSeasonClosed(season: Season): ChannelMessage {
  return channelMessage(
    [
      `🏁 <@${season.closedBy}> đã chốt mùa *#${season.number}* (kết thúc ${formatSeasonDate(season.closedAt)}).`,
      "",
      `👑 Nhà vô địch: ${championNames(season.entries)} với *${season.entries[0].count}* sticker!`,
      "",
      "Top 3:",
      ...topThreeLines(season.entries),
      "",
      "Điểm của mùa này đã được xoá khỏi bảng. Chốt nhầm? Gõ `/poke reset undo` để hoàn tác.",
    ].join("\n")
  );
}

/**
 * Channel announcement after undoing a season (Vietnamese).
 */
export function formatSeasonRestored(season: Season): ChannelMessage {
  return channelMessage(
    `↩️ <@${season.restoredBy}> đã hoàn tác lần chốt mùa *#${season.number}* (kết thúc ${formatSeasonDate(season.closedAt)}). Điểm của mùa đó đã được cộng lại vào bảng hiện tại.`
  );
}

/**
 * Channel notice when closing or undoing a season failed (Vietnamese).
 */
export function formatSeasonActionFailed(kind: "reset" | "undo"): ChannelMessage {
  if (kind === "reset") {
    return channelMessage(
      "⚠️ Chốt mùa thất bại, bảng điểm có thể còn nguyên hoặc mới xoá được một phần. Đợi khoảng một phút rồi gõ lại `/poke reset confirm`: nếu mùa đã được lưu, lệnh sẽ chốt nốt đúng mùa đó và giữ lại điểm cho thêm sau khi lỗi. Hoàn tác bằng `/poke reset undo confirm` cũng không cộng đôi."
    );
  }
  return channelMessage("⚠️ Hoàn tác thất bại, có thể mới cộng lại được một phần điểm. Đừng gõ lại ngay: hãy kiểm tra `/poke leaderboard` và `/poke reset undo` (còn hiện mùa đó nghĩa là chưa hoàn tác được).");
}

/**
 * List of closed seasons (ephemeral).
 */
export function formatHistory(seasons: Season[]): SlackResponse {
  if (seasons.length === 0) {
    return ephemeral("📜 *Season history*\n\n_No season has been closed yet._");
  }

  const lines = seasons.map(
    (season) =>
      `• Season #${season.number} · ended ${formatSeasonDate(season.closedAt)} · 👑 ${championNames(season.entries)} (*${season.entries[0].count}*)`
  );

  return ephemeral(
    [
      "📜 *Season history*",
      "",
      ...lines,
      "",
      "_Use `/poke history <season number>` to see a full season._",
    ].join("\n")
  );
}

/**
 * Full board of a closed season (ephemeral).
 */
export function formatSeason(season: Season): SlackResponse {
  return ephemeral(
    `🏆 *Season #${season.number}* — ended ${formatSeasonDate(season.closedAt)}\n\n${buildRankingLines(season.entries).join("\n")}`
  );
}

type MessageBlock =
  | { type: "section"; text: { type: string; text: string } }
  | { type: "image"; image_url: string; alt_text: string };

interface SlackResponse {
  response_type: "in_channel" | "ephemeral";
  blocks: Array<{
    type: string;
    text: { type: string; text: string };
  }>;
}
