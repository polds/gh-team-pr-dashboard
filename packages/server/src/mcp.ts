import type { Login } from "@radar/core";
import type { Board } from "./board.ts";
import type { Clock } from "./clock.ts";
import type { Config } from "./config.ts";

/** Serves the Model Context Protocol endpoint. The caller authenticates the request and names the person the agent acts for. */
export interface Mcp {
	fetch(request: Request, viewer: Login): Promise<Response>;
}

export interface McpDeps {
	board: Board;
	clock: Clock;
	config: Config;
}

export function createMcp(_deps: McpDeps): Mcp {
	return {
		fetch: async () => new Response(null, { status: 501 }),
	};
}
