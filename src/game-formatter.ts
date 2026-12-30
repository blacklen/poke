import {
  DEFAULT_KILL_REWARD,
  DEFAULT_LIFE_PRICE,
  STICKER_MAX_LIVES,
  MAX_PLAYERS,
  findWinner,
  gameResult,
  playerStates,
} from "./game";
import type { GameEvent, PlayerResult, PlayerState, SeasonStats, SetupProblem, Title } from "./game";
import type { Game } from "./games-db";
import { MEDALS, pick, interpolate } from "./formatter";
import type { ChannelMessage, MessageBlock, Modal, SlackResponse } from "./formatter";
import type { StickerEntry } from "./stickers";
import templates from "./templates.json";

/** Slack sends these back when a popup is confirmed or a button is pressed. */
export const START_CALLBACK_ID = "game_start";
export const KILL_CALLBACK_ID = "game_kill";
export const REBUY_CALLBACK_ID = "game_rebuy";
export const EDIT_CALLBACK_ID = "game_edit";
export const ADD_CALLBACK_ID = "game_add";
export const END_CALLBACK_ID = "game_end";
export const CANCEL_CALLBACK_ID = "game_cancel_confirmed";
export const KILL_ACTION_ID = "game_open_kill";
export const REBUY_ACTION_ID = "game_open_rebuy";
export const MENU_ACTION_ID = "game_menu"; // the "⋯" menu; its value is "<choice>:<game id>"
export const CANCEL_ACTION_ID = "game_cancel";

/** Field names in the popups. Each field has the same block_id and action_id, unless noted. */
export const FIELD = {
  regulars: "regulars", // tick lists of 10, block_id "regulars-<n>"
  players: "players",
  lifePrice: "life_price",
  killReward: "kill_reward",
  killer: "killer",
  dead: "dead",
  buyer: "buyer",
  line: "line",
  mode: "mode",
  runnerUp: "runner_up",
} as const;

const mention = (id: string): string => `<@${id}>`;
const plain = (text: string) => ({ type: "plain_text" as const, text });
const section = (text: string): MessageBlock => ({
  type: "section",
  text: { type: "mrkdwn", text },
});

/** 92000 -> "92k", 12500 -> "12,5k", 1250000 -> "1.250k" */
export function formatMoney(amount: number): string {
  const [whole, decimals] = String(Math.abs(amount) / 1000).split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+$)/g, ".");
  return `${amount < 0 ? "-" : ""}${grouped}${decimals ? `,${decimals}` : ""}k`;
}

function formatNet(amount: number): string {
  return (amount > 0 ? "+" : "") + formatMoney(amount);
}

export function eventText(event: GameEvent, name: (id: string) => string = mention): string {
  return event.type === "kill"
    ? `${name(event.killer)} hạ ${name(event.player)}`
    : `${name(event.player)} mua thêm mạng`;
}

function eventLines(events: GameEvent[]): string[] {
  return events.map((event, i) => `${i + 1}. ${eventText(event)}`);
}

/** Slack allows 3000 characters per block, and people can buy any number of lives. */
function eventSections(events: GameEvent[]): MessageBlock[] {
  const lines = eventLines(events);
  const blocks: MessageBlock[] = [];
  for (let i = 0; i < lines.length; i += 40) {
    blocks.push(section((i === 0 ? "*Diễn biến*\n" : "") + lines.slice(i, i + 40).join("\n")));
  }
  return blocks;
}

const noSticker = (lives: number): string =>
  `không nhận sticker vì đã dùng ${lives} mạng`;

function resultLines(result: PlayerResult[]): string[] {
  return result.map(
    (p, i) =>
      `${["🥇", "🥈"][i] ?? "▫️"} ${mention(p.userId)}  🔪 ${p.kills}  💰 *${formatNet(p.net)}*` +
      (p.lives > 1 ? `  (${p.lives} mạng)` : "")
  );
}

const option = (text: string, value: string) => ({ text: plain(text.slice(0, 75)), value });
const nameIn = (game: Game) => (id: string) => game.names[id] ?? id;

function button(actionId: string, value: string, text: string, extra: object = {}): object {
  return { type: "button", action_id: actionId, value, text: plain(text), ...extra };
}

/** The one message that follows a game from start to end. */
export function formatGame(game: Game): ChannelMessage {
  const { setup, events } = game;
  const states = playerStates(setup, events).sort((a, b) => b.kills - a.kills);
  const alive = states.filter((s) => s.left > 0);
  const dead = states.filter((s) => s.left <= 0);
  const result = game.status === "finished" ? gameResult(setup, events, game.runnerUp ?? "") : null;
  const names = (list: PlayerState[]) =>
    list
      .map(
        (s) =>
          mention(s.userId) +
          (s.kills > 0 ? ` 🔪 ${s.kills}` : "") +
          (s.left > 1 ? ` (còn ${s.left} mạng)` : "") +
          (s.lives > STICKER_MAX_LIVES ? ` (đã dùng ${s.lives} mạng, thắng không có sticker)` : "")
      )
      .join("\n");

  let title: string;
  if (game.status === "cancelled") {
    title = "🚫 *Ván đã hủy*, không tính gì cả";
  } else if (game.status === "finished") {
    title = "🏁 *Ván đã kết thúc*, xem tổng kết trong thread";
  } else if (findWinner(setup, events)) {
    title = "🏁 *Còn 1 người!* Bấm *⋯* → *End* để chốt ván";
  } else if (alive.length === 2) {
    title = `⚔️ *Heads up:* ${mention(alive[0].userId)} vs ${mention(alive[1].userId)}`;
  } else {
    title = `🃏 *Ván đang chơi* · còn ${alive.length}/${states.length} người`;
  }

  const blocks: MessageBlock[] = [
    section(
      `${title}\n1 mạng ${formatMoney(setup.lifePrice)} · 1 kill ${formatMoney(setup.killReward)}`
    ),
  ];
  if (result) {
    blocks.push(section(resultLines(result).join("\n")));
  } else {
    if (alive.length > 0) blocks.push(section(`*Còn sống*\n${names(alive)}`));
    if (dead.length > 0) blocks.push(section(`💀 *Đã chết*\n${names(dead)}`));
  }
  if (events.length > 0) {
    blocks.push(...eventSections(events));
  }

  if (game.status === "playing") {
    const id = String(game.id);
    const choice = (value: MenuChoice, text: string) => option(text, `${value}:${id}`);
    blocks.push({
      type: "actions",
      elements: [
        button(KILL_ACTION_ID, id, "Ghi kill", { style: "primary" }),
        button(REBUY_ACTION_ID, id, "Mua thêm mạng"),
        {
          type: "overflow",
          action_id: MENU_ACTION_ID,
          options: [
            choice("end", "End"),
            choice("edit", "Sửa diễn biến"),
            choice("add", "Thêm người"),
            choice("cancel", "Hủy ván"),
          ],
        },
      ],
    });
  }

  return { text: "🃏 Ván poker", blocks };
}

export type MenuChoice = "end" | "edit" | "add" | "cancel";

/** Posted in the game's thread when it ends. */
export function formatGameSummary(game: Game, result: PlayerResult[]): ChannelMessage {
  const [winner, runnerUp] = result;
  const mostKills = Math.max(...result.map((p) => p.kills));
  const killers = result.filter((p) => p.kills === mostKills).map((p) => mention(p.userId));
  return {
    text: "📋 Tổng kết ván",
    blocks: [
      section(
        [
          "📋 *Tổng kết ván*",
          `👑 ${mention(winner.userId)} thắng${winner.lives > STICKER_MAX_LIVES ? ` (${noSticker(winner.lives)})` : ""}, 🥈 ${mention(runnerUp.userId)} về nhì`,
          `🔪 Nhiều kill nhất: ${killers.join(", ")} (${mostKills})`,
        ].join("\n")
      ),
      section(resultLines(result).join("\n")),
      ...eventSections(game.events),
    ],
  };
}

export function formatKillMilestones(reached: { userId: string; kills: number }[]): ChannelMessage {
  const text = reached
    .map(({ userId, kills }) =>
      interpolate(pick(templates.killMilestone.templates), {
        user: mention(userId),
        kills: String(kills),
      })
    )
    .join("\n\n");
  return { text, blocks: [section(text)] };
}

/** Shown to someone who types `/poke start` while a game is running in the channel. */
export function formatGameAlreadyRunning(game: Game): SlackResponse {
  const link = game.messageTs
    ? `<https://slack.com/archives/${game.channelId}/p${game.messageTs.replace(".", "")}|Mở ván đang chơi>`
    : "";
  return {
    response_type: "ephemeral",
    blocks: [
      section(`🃏 Channel này đang có 1 ván chưa xong. ${link}`),
      { type: "actions", elements: [button(CANCEL_ACTION_ID, String(game.id), "Hủy ván đó", { style: "danger" })] },
    ],
  };
}

function gameModal(callbackId: string, metadata: string, title: string, submit: string, blocks: MessageBlock[]): Modal {
  return {
    type: "modal",
    callback_id: callbackId,
    private_metadata: metadata,
    title: plain(title),
    submit: plain(submit),
    close: plain("Đóng"),
    blocks,
  };
}

type InputBlock = Extract<MessageBlock, { type: "input" }>;

function input(field: string, label: string, element: object, hint?: string): InputBlock {
  return {
    type: "input",
    block_id: field,
    label: plain(label),
    element: { action_id: field, ...element },
    ...(hint ? { hint: plain(hint) } : {}),
  };
}

/** Tick people who played here before; anyone else is searched by name. */
function playerFields(regulars: string[]): MessageBlock[] {
  const blocks: MessageBlock[] = [];
  // Slack allows 10 choices per tick list
  for (let i = 0; i < regulars.length; i += 10) {
    blocks.push({
      ...input(`${FIELD.regulars}-${i / 10}`, i === 0 ? "Người chơi" : "Người chơi (tiếp)", {
        type: "checkboxes",
        action_id: FIELD.regulars,
        options: regulars.slice(i, i + 10).map((id) => ({
          text: { type: "mrkdwn", text: mention(id) },
          value: id,
        })),
      }),
      optional: true,
    });
  }
  blocks.push({
    ...input(FIELD.players, regulars.length > 0 ? "Người khác" : "Người chơi", {
      type: "multi_users_select",
      max_selected_items: MAX_PLAYERS,
    }),
    optional: regulars.length > 0,
  });
  return blocks;
}

export function formatStartModal(channelId: string, regulars: string[]): Modal {
  const money = (value: number) => ({
    type: "number_input",
    is_decimal_allowed: false,
    min_value: "0",
    initial_value: String(value),
  });
  return gameModal(START_CALLBACK_ID, channelId, "Bắt đầu ván", "Bắt đầu", [
    ...playerFields(regulars),
    input(FIELD.lifePrice, "Tiền 1 mạng (VND)", money(DEFAULT_LIFE_PRICE)),
    input(FIELD.killReward, "Thưởng 1 kill (VND)", money(DEFAULT_KILL_REWARD)),
  ]);
}

export function formatAddModal(game: Game, regulars: string[]): Modal {
  return gameModal(
    ADD_CALLBACK_ID,
    String(game.id),
    "Thêm người",
    "Thêm",
    playerFields(regulars.filter((id) => !game.setup.players.includes(id)))
  );
}

// Dropdowns show plain text only, so they need real names instead of mentions
function playerSelect(
  type: "static_select" | "multi_static_select",
  game: Game,
  ids: string[],
  selected?: string
) {
  const choice = (id: string) => option(nameIn(game)(id), id);
  return {
    type,
    placeholder: plain("Chọn"),
    options: ids.map(choice),
    ...(selected ? { initial_option: choice(selected) } : {}),
  };
}

export function formatKillModal(game: Game): Modal {
  const { players } = game.setup;
  return gameModal(KILL_CALLBACK_ID, String(game.id), "Ghi kill", "Lưu", [
    input(FIELD.killer, "Ai hạ?", playerSelect("static_select", game, players)),
    input(FIELD.dead, "Ai chết?", playerSelect("multi_static_select", game, players)),
  ]);
}

export function formatRebuyModal(game: Game): Modal {
  return gameModal(REBUY_CALLBACK_ID, String(game.id), "Mua thêm mạng", "Lưu", [
    input(
      FIELD.buyer,
      "Ai mua?",
      playerSelect("static_select", game, game.setup.players),
      `Mua tới mạng thứ ${STICKER_MAX_LIVES + 1} thì thắng chỉ có tiền, không có sticker`
    ),
  ]);
}

export type EditMode = "change" | "remove";

/** Slack keeps what was typed while the block_id stays the same, so each line has its own. */
export const editBlockId = (field: string, line: number): string => `${field}-${line}`;

/** Change or remove any line. Redrawn each time another line or mode is picked. */
export function formatEditModal(
  game: Game,
  line = game.events.length - 1,
  mode: EditMode = "change"
): Modal {
  const event = game.events[line];
  const lines = game.events.map((e, i) => option(`${i + 1}. ${eventText(e, nameIn(game))}`, String(i)));
  const modes = [option("Đổi người", "change"), option("Xóa dòng này", "remove")];
  const person = (field: string, label: string, selected: string): MessageBlock =>
    input(editBlockId(field, line), label, {
      ...playerSelect("static_select", game, game.setup.players, selected),
      action_id: field,
    });

  const blocks: MessageBlock[] = [
    {
      ...input(FIELD.line, "Dòng nào?", {
        type: "static_select",
        options: lines,
        initial_option: lines[line],
      }),
      dispatch_action: true,
    },
    {
      ...input(FIELD.mode, "Làm gì?", {
        type: "radio_buttons",
        options: modes,
        initial_option: modes.find((m) => m.value === mode),
      }),
      dispatch_action: true,
    },
  ];
  if (mode === "change" && event.type === "rebuy") {
    blocks.push(person(FIELD.buyer, "Ai mua?", event.player));
  } else if (mode === "change" && event.type === "kill") {
    blocks.push(
      person(FIELD.killer, "Ai hạ?", event.killer),
      person(FIELD.dead, "Ai chết?", event.player)
    );
  }
  return gameModal(EDIT_CALLBACK_ID, `${game.id}:${game.version}`, "Sửa diễn biến", "Lưu", blocks);
}

/** Confirm the end, or say what is still missing. */
export function formatEndModal(game: Game): Modal {
  const { setup, events } = game;
  const winner = findWinner(setup, events);
  if (!winner) {
    return formatGameNoticeModal(`⚠️ *Chưa End được.*\n${missingLines(game).join("\n")}`);
  }
  // Usually the last one written down, but lines may be out of order: people can change it
  const others = setup.players.filter((id) => id !== winner);
  const lastDead = events.filter((e) => e.type === "kill" && e.player !== winner).at(-1)?.player;
  const states = playerStates(setup, events);
  const { lives } = states.find((s) => s.userId === winner)!;
  const kills = states
    .filter((s) => s.kills > 0)
    .sort((a, b) => b.kills - a.kills)
    .map((s) => `${mention(s.userId)} 🔪 ${s.kills}`);
  return gameModal(END_CALLBACK_ID, `${game.id}:${game.version}`, "End ván này?", "End", [
    section(`👑 ${mention(winner)} thắng, ${lives > STICKER_MAX_LIVES ? noSticker(lives) : "nhận 1 sticker"}\n${kills.join("\n")}`),
    input(
      FIELD.runnerUp,
      "Ai về nhì?",
      playerSelect("static_select", game, others, lastDead),
      "Người về nhì không mất tiền. End rồi thì không sửa được nữa."
    ),
  ]);
}

function missingLines(game: Game): string[] {
  const states = playerStates(game.setup, game.events);
  const alive = states.filter((s) => s.left > 0);
  const lines = states
    .filter((s) => s.left < 0)
    .map(
      (s) =>
        `• ${mention(s.userId)} chết ${s.deaths} lần mà chỉ có ${s.lives} mạng: thiếu dòng mua thêm mạng, hoặc thừa 1 kill.`
    );
  if (alive.length > 1) {
    const names = alive.map((s) => mention(s.userId) + (s.left > 1 ? ` (${s.left} mạng)` : ""));
    lines.push(`• Còn ${alive.length} người chưa chết: ${names.join(", ")}.`);
  } else if (alive.length === 0) {
    lines.push("• Cả bàn đều đã chết, chắc có dòng nào bị ghi thừa.");
  }
  return lines;
}

export function formatCancelModal(game: Game): Modal {
  return gameModal(CANCEL_CALLBACK_ID, String(game.id), "Hủy ván này?", "Hủy ván", [
    section("Ván này sẽ không được tính gì cả: không sticker, không kill, không tiền."),
  ]);
}

/** Popup with only a message, when there is nothing left to do in it. */
export function formatGameNoticeModal(text: string): Modal {
  return {
    type: "modal",
    title: plain("Ván poker"),
    close: plain("Đóng"),
    blocks: [section(text)],
  };
}

export const GAME_GONE = "⚠️ Ván này đã kết thúc hoặc đã hủy rồi. Chưa có gì thay đổi.";
export const GAME_CHANGED =
  "⚠️ Vừa có người khác cập nhật ván này. Xem lại tin của ván rồi bấm lại nhé.";

export const SETUP_ERRORS: Record<SetupProblem, { field: string; text: string }> = {
  few_players: { field: FIELD.players, text: "Cần ít nhất 2 người chơi." },
  many_players: { field: FIELD.players, text: `Tối đa ${MAX_PLAYERS} người chơi.` },
  life_price: { field: FIELD.lifePrice, text: "Số tiền chưa hợp lệ." },
  kill_reward: {
    field: FIELD.killReward,
    text: "Tối đa bằng nửa tiền 1 mạng, nếu không tiền cả bàn có thể không đủ để chia.",
  },
};

function titleLines(stats: SeasonStats): string[] {
  const { titles } = stats;
  const line = (label: string, title: Title | null, value: (v: number) => string) =>
    title ? [`${label}: ${title.userIds.map(mention).join(", ")} (${value(title.value)})`] : [];
  const times = (v: number) => `${v} lần`;
  return [
    ...line("🔪 *Vua kill*", titles.kills, (v) => `${v} kill`),
    ...line("🥈 *Vua về nhì*", titles.runnerUp, times),
    ...line("💀 *Vua bay màu*", titles.deaths, (v) => `chết ${v} lần`),
    ...line("🔄 *Vua mua mạng*", titles.rebuys, times),
    ...(titles.prey
      ? [
          `🎯 *Con mồi quen*: ${titles.prey.pairs
            .map((p) => `${mention(p.killer)} hạ ${mention(p.player)}`)
            .join(", ")} (${times(titles.prey.value)})`,
        ]
      : []),
    ...line("💰 *Đại gia*", titles.richest, formatNet),
    ...line("🏧 *Cây ATM*", titles.poorest, formatNet),
  ];
}

/** Stickers, kills and money per person, then the season's titles. */
export function formatStatsBoard(
  header: string,
  entries: StickerEntry[],
  stats: SeasonStats
): SlackResponse {
  const stickers = new Map(entries.map((e) => [e.userId, e.count]));
  const played = new Map(stats.players.map((p) => [p.userId, p]));
  // `entries` is already in board order, so equal stickers and kills keep that order
  const rows = [...new Set([...stickers.keys(), ...played.keys()])]
    .map((userId) => ({
      userId,
      stickers: stickers.get(userId) ?? 0,
      kills: played.get(userId)?.kills ?? 0,
      net: played.get(userId)?.net ?? 0,
    }))
    .sort((a, b) => b.stickers - a.stickers || b.kills - a.kills || b.net - a.net);

  const lines = rows.map(
    (r, i) =>
      `${MEDALS[i] ?? `${i + 1}.`} ${mention(r.userId)}  🌟 *${r.stickers}*  🔪 ${r.kills}  💰 ${formatNet(r.net)}`
  );
  const blocks: SlackResponse["blocks"] = [section(`${header} · ${stats.games} ván`)];
  // Slack allows 3000 characters per block
  for (let i = 0; i < lines.length; i += 30) {
    blocks.push(section(lines.slice(i, i + 30).join("\n")));
  }
  blocks.push(section(titleLines(stats).join("\n")));
  return { response_type: "ephemeral", blocks };
}
