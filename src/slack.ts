import type { ChannelMessage } from "./formatter";

export interface Env {
  LEADERBOARD: KVNamespace;
  ARCHIVE: KVNamespace;
  GAMES: D1Database;
  SLACK_SIGNING_SECRET: string;
  SLACK_BOT_TOKEN: string;
  RESET_ALLOWED_USERS?: string; // Slack user IDs, comma-separated
}

interface SlackResult {
  ok: boolean;
  error?: string;
  ts?: string; // the message, for chat.postMessage
}

/** Call a Slack Web API method. Slack reports errors as HTTP 200 with `ok: false`. */
export async function slackApi(env: Env, method: string, payload: object): Promise<SlackResult> {
  const response = await fetch(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      Authorization: `Bearer ${env.SLACK_BOT_TOKEN}`,
    },
    body: JSON.stringify(payload),
  });
  const result = (await response.json()) as SlackResult;
  if (!result.ok) {
    console.error(`Slack ${method} failed:`, result.error);
  }
  return result;
}

interface SlackUser {
  name: string; // username, unique
  real_name?: string;
  profile?: { display_name?: string };
}

/**
 * Names as people see them in Slack. Needs the `users:read` scope.
 * Someone whose name cannot be read is left out. Two people with the same name get their username added.
 */
export async function getUserNames(env: Env, ids: string[]): Promise<Record<string, string>> {
  const users = await Promise.all(
    ids.map(async (id) => {
      try {
        // This method does not take JSON
        const response = await fetch(`https://slack.com/api/users.info?user=${id}`, {
          headers: { Authorization: `Bearer ${env.SLACK_BOT_TOKEN}` },
        });
        const result = (await response.json()) as { ok: boolean; error?: string; user?: SlackUser };
        if (result.ok && result.user) {
          const { user } = result;
          const name = user.profile?.display_name || user.real_name || user.name;
          return [{ id, name, username: user.name }];
        }
        console.error("Slack users.info failed:", result.error);
      } catch (err) {
        console.error("Slack users.info failed:", err);
      }
      return [];
    })
  );
  const known = users.flat();
  return Object.fromEntries(
    known.map(({ id, name, username }) => {
      const shared = known.some((other) => other.id !== id && other.name === name);
      return [id, shared ? `${name} (${username})` : name];
    })
  );
}

export async function callSlack(env: Env, method: string, payload: object): Promise<boolean> {
  return (await slackApi(env, method, payload)).ok;
}

/**
 * Post to the channel. If the bot cannot post there (not a member), send it to the person directly:
 * the announcement carries the only undo button, so it must not get lost.
 */
export async function announce(
  env: Env,
  channelId: string,
  userId: string,
  message: ChannelMessage
): Promise<void> {
  if (!(await callSlack(env, "chat.postMessage", { channel: channelId, ...message }))) {
    await callSlack(env, "chat.postMessage", { channel: userId, ...message });
  }
}

/** The parts we use of what Slack sends when someone confirms a popup or presses a button. */
export interface Interaction {
  type: string;
  user: { id: string };
  trigger_id?: string;
  view?: {
    id?: string;
    callback_id: string;
    private_metadata: string;
    state?: { values: Record<string, Record<string, InputValue>> };
  };
  actions?: { action_id: string; value?: string; selected_option?: { value: string } }[];
  channel?: { id: string };
  response_url?: string;
}

/** What someone filled in for one field of a popup. */
export interface InputValue {
  value?: string | null;
  selected_users?: string[];
  selected_option?: { value: string } | null;
  selected_options?: { value: string }[];
}

/** Answer a button press, e.g. with a note only that person sees. */
export async function respondTo(interaction: Interaction, body: object): Promise<void> {
  if (interaction.response_url) {
    await fetch(interaction.response_url, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(body),
    });
  }
}
