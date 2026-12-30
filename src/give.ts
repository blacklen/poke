import { getLeaderboard, updateStickers } from "./stickers";
import { formatCongratsMessage, formatSurpassMessage, formatTieMessage } from "./formatter";
import { callSlack } from "./slack";
import type { Env } from "./slack";

/** Add (or remove) stickers and post about it: congrats, plus who was passed or tied. */
export async function giveStickers(
  env: Env,
  channelId: string,
  targetUserId: string,
  amount: number
): Promise<void> {
  // Snapshot leaderboard before update to detect surpassing
  const oldLeaderboard = await getLeaderboard(env.LEADERBOARD);
  const oldRank = oldLeaderboard.findIndex((e) => e.userId === targetUserId);
  const oldTotal = oldRank === -1 ? 0 : oldLeaderboard[oldRank].count;

  const newTotal = await updateStickers(
    env.LEADERBOARD,
    targetUserId,
    amount
  );

  // Get leaderboard to find recipient's new rank
  const leaderboard = await getLeaderboard(env.LEADERBOARD);
  const idx = leaderboard.findIndex((e) => e.userId === targetUserId);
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
      userId: targetUserId,
      newTotal,
      oldTotal,
      rank,
      amount: amount,
    }),
  ];

  // Detect and announce surpassing or tying (only when giving stickers)
  if (amount > 0) {
    const newRank = rank - 1; // 0-indexed
    const oldRankIdx = oldRank === -1 ? oldLeaderboard.length : oldRank;
    const candidates = oldLeaderboard.slice(newRank, oldRankIdx).filter(
      (e) => e.userId !== targetUserId
    );

    const surpassed = candidates.filter((e) => e.count < newTotal);
    const tied = leaderboard.filter(
      (e) => e.userId !== targetUserId && e.count === newTotal
    );

    if (surpassed.length > 0) {
      const dethronedChampion =
        oldLeaderboard.length > 0 &&
        surpassed.some((e) => e.userId === oldLeaderboard[0].userId);
      messages.push(
        formatSurpassMessage(
          targetUserId,
          surpassed.map((e) => e.userId),
          dethronedChampion
        )
      );
    } else if (tied.length > 0) {
      messages.push(
        formatTieMessage(
          targetUserId,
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

  await callSlack(env, "chat.postMessage", {
    channel: channelId,
    text: combinedText,
    blocks: lastGif ? [textBlock, lastGif] : [textBlock],
  });
}
