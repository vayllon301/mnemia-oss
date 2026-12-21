import type { AuthInfo, McpServer, ScopeChallenge } from "@modelcontextprotocol/server";

/**
 * Decides whether a tool call needs more OAuth scopes than the caller's token has.
 *
 * Returning a challenge refuses the call. Over Streamable HTTP, when the host passes the verified token as
 * `authInfo` to `handleMcpRequest`, the answer is the standard `HTTP 403` with
 * `WWW-Authenticate: Bearer error="insufficient_scope", scope="..."` (MCP authorization, scope challenge), so a capable
 * client can ask the person for more and retry. It is called for every `tools/call`, including tools registered after
 * this option was set and names that no tool has, so a new tool cannot skip it.
 */
export type ToolScopeChallenge = (context: {
  toolName: string;
  authInfo?: AuthInfo | undefined;
}) => ScopeChallenge | undefined | Promise<ScopeChallenge | undefined>;

const deniedResult = (toolName: string, challenge: ScopeChallenge) => ({
  content: [
    {
      type: "text" as const,
      text:
        `This connection is not allowed to use ${toolName}. It needs the OAuth scope ${challenge.scopes.join(" ")}; ` +
        "the person can grant it by connecting again or in the settings of their account.",
    },
  ],
  isError: true,
});

/**
 * Applies `check` to every tool call of `server`.
 *
 * Two layers: the HTTP scope challenge, which the SDK runs before the request reaches the server, and a `tools/call`
 * middleware, which refuses the call as a tool error on transports without that check (stdio, in memory). Middleware
 * that an extension adds runs outside this one, so a tool an extension answers itself (`upload_image` with the files
 * extension) is only guarded over HTTP. Tools stay in `tools/list`: a client only learns that it can ask for a scope
 * by calling the tool.
 */
export function guardToolScopes(server: McpServer, check: ToolScopeChallenge): void {
  const resolveBase = server.resolveScopeChallenge;
  server.resolveScopeChallenge = async (context) => {
    if (context.request.method === "tools/call") {
      const toolName = (context.request.params as { name?: unknown } | undefined)?.name;
      if (typeof toolName === "string") {
        const challenge = await check({ toolName, authInfo: context.authInfo });
        if (challenge) return challenge;
      }
    }
    return resolveBase(context);
  };

  server.server.use("tools/call", async (request, context, next) => {
    const toolName = (request.params as { name?: unknown } | undefined)?.name;
    if (typeof toolName === "string") {
      const challenge = await check({ toolName, authInfo: context.http?.authInfo });
      if (challenge) return deniedResult(toolName, challenge);
    }
    return next(request, context);
  });
}
