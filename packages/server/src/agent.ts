import { z } from "zod";
import { asLogin } from "@radar/core";
import type { Login } from "@radar/core";
import type { Clock } from "./clock.ts";
import type { Config } from "./config.ts";
import { createSealedCodec } from "./session.ts";
import type { Store } from "./store.ts";

export const AGENT_TOKEN_PREFIX = "radar_agent_";
export const AGENT_TOKEN_DAYS = 30;
export const MEMBERSHIP_TTL_MS = 3_600_000;

const TOKEN_LIFE_MS = AGENT_TOKEN_DAYS * 86_400_000;

export interface AgentToken {
	login: Login;
	issuedAt: number;
	expiresAt: number;
}

export interface AgentTokens {
	mint(login: Login, now: Date): { token: string; expiresAt: number };
	/** Null for a token that lacks the prefix, does not decrypt, has expired, outlives `AGENT_TOKEN_DAYS`, or that its person ended. */
	open(token: string, now: Date): AgentToken | null;
	/**
	 * Ends every token that the person created up to and including `now`. Other people's tokens stay.
	 * False when the end could not be saved, so a restart would undo it.
	 */
	endAll(login: Login, now: Date): boolean;
}

const agentTokenSchema = z.object({
	login: z.string().min(1).transform(asLogin),
	issuedAt: z.number(),
	expiresAt: z.number(),
});

export function createAgentTokens({
	mode,
	secret,
	store,
}: {
	mode: Config["mode"];
	secret: string;
	store: Pick<Store, "tokensEndedAt" | "endTokens" | "forgetTokenEndsBefore">;
}): AgentTokens {
	const sealed = createSealedCodec({ mode, secret, purpose: "agent token v1", schema: agentTokenSchema });
	/** GitHub logins ignore case, and a person can change the case of theirs between two sign-ins. */
	const personOf = (login: Login) => asLogin(login.toLowerCase());
	const endedAt = (login: Login) => store.tokensEndedAt(personOf(login));
	/** The clock, or one millisecond past the person's last end when the clock has not moved since. A token or an end that follows an end is then never tied with it. */
	const afterLastEnd = (login: Login, now: Date) => Math.max(now.getTime(), (endedAt(login) ?? Number.NEGATIVE_INFINITY) + 1);

	return {
		mint(login, now) {
			const issuedAt = afterLastEnd(login, now);
			const expiresAt = issuedAt + TOKEN_LIFE_MS;
			return { token: `${AGENT_TOKEN_PREFIX}${sealed.seal({ login, issuedAt, expiresAt })}`, expiresAt };
		},
		open(token, now) {
			const opened = token.startsWith(AGENT_TOKEN_PREFIX) ? sealed.open(token.slice(AGENT_TOKEN_PREFIX.length), now) : null;
			if (opened === null || opened.expiresAt - opened.issuedAt > TOKEN_LIFE_MS) return null;
			const ended = endedAt(opened.login);
			return ended !== null && opened.issuedAt <= ended ? null : opened;
		},
		endAll(login, now) {
			const saved = store.endTokens(personOf(login), afterLastEnd(login, now));
			store.forgetTokenEndsBefore(now.getTime() - TOKEN_LIFE_MS);
			return saved;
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
