import { sha256 } from "../crypto";

type Env = Readonly<Record<string, string | undefined>>;

/** A Slack app for one workspace and one owner. No destination comes from a message or tool. */
export function slackConfig(env: Env = process.env) {
  const team = env.SLACK_TEAM_ID?.trim() ?? "";
  const owner = env.SLACK_OWNER_USER_ID?.trim() ?? "";
  if (!/^T[A-Z0-9]{6,31}$/.test(team) || !/^[UW][A-Z0-9]{6,31}$/.test(owner)) return null;
  const signingSecret = env.SLACK_SIGNING_SECRET?.trim() ?? "";
  const botToken = env.SLACK_BOT_TOKEN?.trim() ?? "";
  return {
    team,
    owner,
    // Keep queued records bound to the workspace and owner, even across a configuration change.
    target: sha256(`${team}/${owner}`),
    signingSecret: /^\S{32,}$/.test(signingSecret) ? signingSecret : null,
    botToken: /^xoxb-[A-Za-z0-9-]+$/.test(botToken) ? botToken : null,
  };
}

/** Configuration only. Expose neither credential to the dashboard. */
export function slackStatus(env: Env = process.env) {
  const config = slackConfig(env);
  return { inbound: Boolean(config?.signingSecret), outbound: Boolean(config?.botToken) };
}
