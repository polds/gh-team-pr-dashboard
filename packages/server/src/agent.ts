import { z } from "zod";
import { asLogin } from "@radar/core";
import type { Login } from "@radar/core";
import type { Clock } from "./clock.ts";
import type { Config } from "./config.ts";
import { createSealedCodec } from "./session.ts";

/** Lets a person and a secret scanner recognize an agent token. */
export const AGENT_TOKEN_PREFIX = "radar_agent_";
export const AGENT_TOKEN_DAYS = 30;
/** How long `/mcp` trusts one answer about organization membership. */
export const MEMBERSHIP_TTL_MS = 3_600_000;

/** The person an agent acts for. It holds no GitHub token, so an agent can read the board and write nowhere. */
export interface AgentToken {
	login: Login;
	/** Epoch milliseconds. */
	expiresAt: number;
}

export interface AgentTokenCodec {
	mint(login: Login, now: Date): { token: string; expiresAt: number };
	/** Null for a token that lacks the prefix, does not decrypt, or has expired. */
	open(token: string, now: Date): AgentToken | null;
}

const agentTokenSchema = z.object({
	login: z.string().min(1).transform(asLogin),
	expiresAt: z.number(),
});

/** The server stores nothing about a token. Rotating the session secret revokes every one. */
export function createAgentTokenCodec({ mode, secret }: { mode: Config["mode"]; secret: string }): AgentTokenCodec {
	const sealed = createSealedCodec({ mode, secret, purpose: "agent token v1", schema: agentTokenSchema });
	return {
		mint(login, now) {
			const expiresAt = now.getTime() + AGENT_TOKEN_DAYS * 86_400_000;
			return { token: `${AGENT_TOKEN_PREFIX}${sealed.seal({ login, expiresAt })}`, expiresAt };
		},
		open(token, now) {
			return token.startsWith(AGENT_TOKEN_PREFIX) ? sealed.open(token.slice(AGENT_TOKEN_PREFIX.length), now) : null;
		},
	};
}

export interface MembershipCache {
	/** Throws when the check fails. A failure is not remembered, so the next call asks again. */
	isMember(login: Login): Promise<boolean>;
}

export function createMembershipCache({ check, clock }: { check(login: Login): Promise<boolean>; clock: Clock }): MembershipCache {
	const answers = new Map<Login, { member: boolean; checkedAt: number }>();
	return {
		async isMember(login) {
			const now = clock.now().getTime();
			const cached = answers.get(login);
			if (cached !== undefined && now - cached.checkedAt < MEMBERSHIP_TTL_MS) return cached.member;
			const member = await check(login);
			answers.set(login, { member, checkedAt: now });
			return member;
		},
	};
}
