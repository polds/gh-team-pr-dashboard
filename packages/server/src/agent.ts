import { z } from "zod";
import { asLogin } from "@radar/core";
import type { Login } from "@radar/core";
import type { Clock } from "./clock.ts";
import type { Config } from "./config.ts";
import { createSealedCodec } from "./session.ts";

export const AGENT_TOKEN_PREFIX = "radar_agent_";
export const AGENT_TOKEN_DAYS = 30;
export const MEMBERSHIP_TTL_MS = 3_600_000;

export interface AgentToken {
	login: Login;
	expiresAt: number;
}

export interface AgentTokenCodec {
	mint(login: Login, now: Date): { token: string; expiresAt: number };
	open(token: string, now: Date): AgentToken | null;
}

const agentTokenSchema = z.object({
	login: z.string().min(1).transform(asLogin),
	expiresAt: z.number(),
});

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
	isMember(login: Login): Promise<boolean>;
}

export function createMembershipCache({ check, clock }: { check(login: Login): Promise<boolean>; clock: Clock }): MembershipCache {
	const answers = new Map<Login, { member: boolean; checkedAt: number }>();
	const asking = new Map<Login, Promise<boolean>>();
	return {
		isMember(login) {
			const now = clock.now().getTime();
			const cached = answers.get(login);
			if (cached !== undefined && now - cached.checkedAt < MEMBERSHIP_TTL_MS) return Promise.resolve(cached.member);
			const underway = asking.get(login);
			if (underway !== undefined) return underway;
			const asked = check(login)
				.then((member) => {
					answers.set(login, { member, checkedAt: now });
					return member;
				})
				.finally(() => asking.delete(login));
			asking.set(login, asked);
			return asked;
		},
	};
}
