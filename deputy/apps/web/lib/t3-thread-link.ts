/** T3 deep links carry literal MCP IDs such as mcp:launch:<id>. Never accept path escapes or a different target. */
export function isT3ThreadLink(link: string, threadId: string, environmentId?: string) {
  const match = /^t3-thread:\/\/v2\/([A-Za-z0-9_-]{1,128})\/((?!\.{1,2}$)[A-Za-z0-9._:-]{1,256})$/.exec(link);
  return Boolean(match && match[2] === threadId && (environmentId === undefined || match[1] === environmentId));
}
