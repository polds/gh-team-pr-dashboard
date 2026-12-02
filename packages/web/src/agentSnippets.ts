import type { AgentTokenResponse } from "@radar/core";

type Connection = Pick<AgentTokenResponse, "mcpUrl" | "token">;

export function claudeCodeCommand({ mcpUrl, token }: Connection): string {
	return `claude mcp add --transport http radar ${mcpUrl} --header "Authorization: Bearer ${token}"`;
}

export function mcpServersJson({ mcpUrl, token }: Connection): string {
	return JSON.stringify({ mcpServers: { radar: { type: "http", url: mcpUrl, headers: { Authorization: `Bearer ${token}` } } } }, null, 2);
}
