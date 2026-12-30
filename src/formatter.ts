import type { Season } from "./archive";
import type { StickerEntry } from "./stickers";
import templates from "./templates.json";

export const MEDALS = ["🥇", "🥈", "🥉"];

/** Slack sends these back when the popup is confirmed or the undo button is pressed. */
export const RESET_CALLBACK_ID = "reset_season";
export const UNDO_ACTION_ID = "undo_season";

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
            "• `/poke start` — Start a game: kills, money and the winner's sticker 🃏",
            "• `/poke @user +1` — Give stickers 🌟",
            "• `/poke @user -1` — Remove stickers",
            "• `/poke leaderboard` — View rankings, kills, money and titles 🏆",
            "• `/poke reset` — Close the season and reset the board (asks first)",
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

export function pick<T>(pool: T[]): T {
  return pool[Math.floor(Math.random() * pool.length)];
}

export function interpolate(template: string, vars: Record<string, string>): string {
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

/** Popup without a submit button, used when there is nothing to confirm. */
function noticeModal(text: string): Modal {
  return {
    type: "modal",
    title: { type: "plain_text", text: "Chốt mùa" },
    close: { type: "plain_text", text: "Đóng" },
    blocks: [{ type: "section", text: { type: "mrkdwn", text } }],
  };
}

/** Shown in the popup when the board became empty before it was confirmed. */
export function formatEmptyBoardModal(): Modal {
  return noticeModal("Bảng đang trống, không có gì để chốt.");
}

/** Shown in the popup when the person who confirmed is not allowed to reset. */
export function formatNotAllowedModal(): Modal {
  return noticeModal("⚠️ Bạn không có quyền chốt mùa. Chưa có gì thay đổi.");
}

/** Shown when `/poke reset` is typed on an empty board (ephemeral). */
export function formatEmptyBoard(): SlackResponse {
  return ephemeral("🏁 _The board is empty, there is nothing to close._");
}

/**
 * Popup asking to confirm closing the season (Vietnamese).
 * The channel is kept in private_metadata: a popup submission does not say where it was opened.
 */
export function formatResetModal(entries: StickerEntry[], channelId: string): Modal {
  return {
    type: "modal",
    callback_id: RESET_CALLBACK_ID,
    private_metadata: channelId,
    title: { type: "plain_text", text: "Chốt mùa?" },
    submit: { type: "plain_text", text: "Chốt mùa" },
    close: { type: "plain_text", text: "Hủy" },
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: [
            `*${entries.length}* người đang trên bảng. Top 3:`,
            ...topThreeLines(entries),
            "",
            "Mọi người sẽ về 0, kết quả được đăng vào channel này.",
          ].join("\n"),
        },
      },
    ],
  };
}

function seasonClosedLines(season: Season): string[] {
  return [
    `🏁 <@${season.closedBy}> đã chốt mùa *#${season.number}* (kết thúc ${formatSeasonDate(season.closedAt)}).`,
    "",
    `👑 Nhà vô địch: ${championNames(season.entries)} với *${season.entries[0].count}* sticker!`,
    "",
    "Top 3:",
    ...topThreeLines(season.entries),
    "",
  ];
}

/**
 * Channel announcement after closing a season (Vietnamese), with the undo button.
 */
export function formatSeasonClosed(season: Season): ChannelMessage {
  const message = channelMessage(
    [...seasonClosedLines(season), "Điểm của mùa này đã được xoá khỏi bảng."].join("\n")
  );
  message.blocks?.push({
    type: "actions",
    elements: [
      {
        type: "button",
        action_id: UNDO_ACTION_ID,
        value: season.closedAt,
        text: { type: "plain_text", text: "Hoàn tác" },
        confirm: {
          title: { type: "plain_text", text: "Hoàn tác chốt mùa?" },
          text: {
            type: "plain_text",
            text: `Điểm của mùa #${season.number} sẽ được cộng lại vào bảng hiện tại. Nếu vừa chốt xong, hãy đợi khoảng một phút rồi hẵng hoàn tác.`,
          },
          confirm: { type: "plain_text", text: "Hoàn tác" },
          deny: { type: "plain_text", text: "Hủy" },
        },
      },
    ],
  });
  return message;
}

/**
 * The same announcement once the season was undone: no button any more.
 */
export function formatSeasonClosedUndone(season: Season): ChannelMessage {
  return channelMessage(
    [...seasonClosedLines(season), "↩️ _Mùa này đã được hoàn tác._"].join("\n")
  );
}

/** Shown only to the person who pressed the undo button of a season that cannot be undone now. */
export function formatCannotUndo(): SlackResponse {
  return ephemeral(
    "⚠️ Chưa hoàn tác được. Chỉ hoàn tác được mùa mới nhất, và mùa này có thể đã được hoàn tác rồi. Nếu vừa chốt xong, đợi khoảng một phút rồi bấm lại. Chưa có gì thay đổi."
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
      "⚠️ Chốt mùa thất bại, bảng điểm có thể còn nguyên hoặc mới xoá được một phần. Đợi khoảng một phút rồi gõ lại `/poke reset`: nếu mùa đã được lưu, lệnh sẽ chốt nốt đúng mùa đó và giữ lại điểm cho thêm sau khi lỗi."
    );
  }
  return channelMessage("⚠️ Hoàn tác thất bại, có thể mới cộng lại được một phần điểm. Đừng bấm lại ngay: hãy kiểm tra `/poke leaderboard` và `/poke history` (còn hiện mùa đó nghĩa là chưa hoàn tác được).");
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

export function formatSeasonTitle(season: Season): string {
  return `🏆 *Season #${season.number}* — ended ${formatSeasonDate(season.closedAt)}`;
}

/**
 * Full board of a closed season (ephemeral).
 */
export function formatSeason(season: Season): SlackResponse {
  return ephemeral(
    `${formatSeasonTitle(season)}\n\n${buildRankingLines(season.entries).join("\n")}`
  );
}

export type MessageBlock =
  | { type: "section"; text: { type: string; text: string } }
  | { type: "image"; image_url: string; alt_text: string }
  | { type: "actions"; elements: object[] }
  | { type: "input"; block_id: string; label: PlainText; element: object; hint?: PlainText; dispatch_action?: boolean; optional?: boolean };

interface PlainText {
  type: "plain_text";
  text: string;
}

export interface Modal {
  type: "modal";
  callback_id?: string;
  private_metadata?: string;
  title: PlainText;
  submit?: PlainText;
  close: PlainText;
  blocks: MessageBlock[];
}

export interface SlackResponse {
  response_type: "in_channel" | "ephemeral";
  blocks: MessageBlock[];
}
