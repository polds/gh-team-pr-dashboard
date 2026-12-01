import { describe, expect, test } from "vitest";
import { claudeCodeCommand, mcpServersJson } from "../src/agentSnippets.ts";

const connection = { mcpUrl: "https://radar.example/mcp", token: "radar_agent_Ab-_9" };

describe("agent snippets", () => {
	test("the Claude Code command adds an HTTP server named radar with the token as a Bearer header", () => {
		expect(claudeCodeCommand(connection)).toBe('claude mcp add --transport http radar https://radar.example/mcp --header "Authorization: Bearer radar_agent_Ab-_9"');
	});

	test("the JSON is an mcpServers entry named radar with the same URL and header", () => {
		expect(JSON.parse(mcpServersJson(connection))).toEqual({
			mcpServers: { radar: { type: "http", url: "https://radar.example/mcp", headers: { Authorization: "Bearer radar_agent_Ab-_9" } } },
		});
	});
});
