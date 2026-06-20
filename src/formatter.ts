import type { StickerEntry } from "./stickers";
import templates from "./templates.json";

const MEDALS = ["🥇", "🥈", "🥉"];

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
