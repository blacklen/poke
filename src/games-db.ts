import type { GameEvent, GameSetup } from "./game";

/** The part of a game people can change, stored as one JSON value. */
export interface GameData {
  setup: GameSetup;
  names: Record<string, string>; // user ID -> name, for the dropdowns; may miss someone
  events: GameEvent[];
  runnerUp?: string; // picked when the game ends
}

export interface Game extends GameData {
  id: number;
  channelId: string;
  messageTs: string | null;
  version: number;
  status: "playing" | "finished" | "cancelled";
}

interface GameRow {
  id: number;
  channel_id: string;
  message_ts: string | null;
  data: string;
  version: number;
  status: Game["status"];
}

const toGame = (row: GameRow): Game => ({
  ...(JSON.parse(row.data) as GameData),
  id: row.id,
  channelId: row.channel_id,
  messageTs: row.message_ts,
  version: row.version,
  status: row.status,
});

function toJson({ setup, names, events, runnerUp }: GameData): string {
  return JSON.stringify({ setup, names, events, runnerUp });
}

export async function getGame(db: D1Database, id: number): Promise<Game | null> {
  const row = await db.prepare("SELECT * FROM games WHERE id = ?1").bind(id).first<GameRow>();
  return row && toGame(row);
}

export async function getRunningGame(db: D1Database, channelId: string): Promise<Game | null> {
  const row = await db
    .prepare("SELECT * FROM games WHERE channel_id = ?1 AND status = 'playing'")
    .bind(channelId)
    .first<GameRow>();
  return row && toGame(row);
}

/** Returns the new game's id, or null if the channel already has a running game. */
export async function createGame(
  db: D1Database,
  channelId: string,
  startedBy: string,
  setup: GameSetup
): Promise<number | null> {
  const row = await db
    .prepare(
      `INSERT INTO games (channel_id, data, started_by, started_at) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT DO NOTHING RETURNING id`
    )
    .bind(channelId, toJson({ setup, names: {}, events: [] }), startedBy, Date.now())
    .first<{ id: number }>();
  return row?.id ?? null;
}

export async function setMessageTs(db: D1Database, id: number, ts: string): Promise<void> {
  await db.prepare("UPDATE games SET message_ts = ?2 WHERE id = ?1").bind(id, ts).run();
}

/** Run an UPDATE and tell whether it changed the game. */
async function changed(statement: D1PreparedStatement): Promise<boolean> {
  return (await statement.run()).meta.changes > 0;
}

/**
 * Save changes to a running game, only if nobody changed it since it was read.
 * Returns false otherwise: read again, check again, retry.
 */
export function saveGame(db: D1Database, game: Game, changes: Partial<GameData>): Promise<boolean> {
  return changed(
    db
      .prepare(
        `UPDATE games SET data = ?3, version = version + 1
         WHERE id = ?1 AND version = ?2 AND status = 'playing'`
      )
      .bind(game.id, game.version, toJson({ ...game, ...changes }))
  );
}

/** True for exactly one caller, and only if the game is still as it was read. */
export function finishGame(db: D1Database, game: Game, runnerUp: string): Promise<boolean> {
  return changed(
    db
      .prepare(
        `UPDATE games SET status = 'finished', finished_at = ?3, data = ?4, version = version + 1
         WHERE id = ?1 AND version = ?2 AND status = 'playing'`
      )
      .bind(game.id, game.version, Date.now(), toJson({ ...game, runnerUp }))
  );
}

export function cancelGame(db: D1Database, id: number): Promise<boolean> {
  return changed(
    db
      .prepare(
        `UPDATE games SET status = 'cancelled', version = version + 1
         WHERE id = ?1 AND status = 'playing'`
      )
      .bind(id)
  );
}

/** Finished games with `after` < finished time <= `until` (ms). */
export async function listFinishedGames(
  db: D1Database,
  after = 0,
  until = Number.MAX_SAFE_INTEGER
): Promise<Game[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM games WHERE status = 'finished' AND finished_at > ?1 AND finished_at <= ?2
       ORDER BY id`
    )
    .bind(after, until)
    .all<GameRow>();
  return results.map(toGame);
}

/** People who played in this channel lately, most recent first. */
export async function recentPlayers(
  db: D1Database,
  channelId: string,
  limit: number
): Promise<string[]> {
  const { results } = await db
    .prepare("SELECT * FROM games WHERE channel_id = ?1 ORDER BY id DESC LIMIT 20")
    .bind(channelId)
    .all<GameRow>();
  return [...new Set(results.flatMap((row) => toGame(row).setup.players))].slice(0, limit);
}
