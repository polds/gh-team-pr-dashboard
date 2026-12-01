import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { z } from "zod";
import { asLogin } from "@radar/core";
import type { Login } from "@radar/core";
import type { Config } from "./config.ts";

export interface Session {
	login: Login;
	avatarUrl: string;
	name: string | null;
	/** Null unless the one-click re-request is on, which is the only use of the token. */
	userToken: string | null;
	/** Epoch milliseconds. */
	expiresAt: number;
}

/** Encrypts a value that carries its own expiry, and opens it again. */
export interface SealedCodec<T extends { expiresAt: number }> {
	seal(value: T): string;
	/** Null for a value that does not decrypt, does not parse, or has expired. */
	open(value: string, now: Date): T | null;
}

export type SessionCodec = SealedCodec<Session>;

export const SESSION_HOURS = 8;

const IV_BYTES = 12;
const TAG_BYTES = 16;

const sessionSchema = z.object({
	login: z.string().min(1).transform(asLogin),
	avatarUrl: z.string(),
	name: z.string().nullable(),
	userToken: z.string().nullable(),
	expiresAt: z.number(),
});

/**
 * AES-256-GCM under a key derived from the secret, the purpose, and the mode. A value sealed for one
 * purpose never opens as another, and a value sealed in demo mode never opens in GitHub mode, even
 * under the same secret.
 */
export function createSealedCodec<T extends { expiresAt: number }>({
	mode,
	secret,
	purpose,
	schema,
}: {
	mode: Config["mode"];
	secret: string;
	purpose: string;
	schema: z.ZodType<T>;
}): SealedCodec<T> {
	const key = Buffer.from(hkdfSync("sha256", secret, "pr-review-radar", `${purpose} ${mode}`, 32));

	return {
		seal(value) {
			const iv = randomBytes(IV_BYTES);
			const cipher = createCipheriv("aes-256-gcm", key, iv);
			const body = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
			return Buffer.concat([iv, body, cipher.getAuthTag()]).toString("base64url");
		},

		open(value, now) {
			const sealed = Buffer.from(value, "base64url");
			if (sealed.length <= IV_BYTES + TAG_BYTES) return null;
			try {
				const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, IV_BYTES));
				decipher.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
				const text = Buffer.concat([decipher.update(sealed.subarray(IV_BYTES, sealed.length - TAG_BYTES)), decipher.final()]).toString("utf8");
				const parsed = schema.safeParse(JSON.parse(text));
				return parsed.success && parsed.data.expiresAt > now.getTime() ? parsed.data : null;
			} catch {
				return null;
			}
		},
	};
}

export function createSessionCodec({ mode, secret }: { mode: Config["mode"]; secret: string }): SessionCodec {
	return createSealedCodec({ mode, secret, purpose: "session cookie v2", schema: sessionSchema });
}

export function sessionExpiry(now: Date, tokenLifetimeSeconds: number | null): number {
	const limit = now.getTime() + SESSION_HOURS * 3_600_000;
	return tokenLifetimeSeconds === null ? limit : Math.min(limit, now.getTime() + tokenLifetimeSeconds * 1000);
}
