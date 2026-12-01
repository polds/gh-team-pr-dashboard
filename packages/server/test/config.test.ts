import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.ts";

const GITHUB_ENV = {
	RADAR_ORG: "acme",
	RADAR_BASE_URL: "https://radar.example.com/",
	RADAR_SESSION_SECRET: "a".repeat(64),
	GITHUB_APP_ID: "123",
	GITHUB_APP_CLIENT_ID: "Iv1.abc",
	GITHUB_APP_CLIENT_SECRET: "client-secret",
	GITHUB_APP_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----",
	GITHUB_WEBHOOK_SECRET: "hook-secret",
};

const noFile = (path: string): string => {
	throw Object.assign(new Error(`no ${path}`), { code: "ENOENT" });
};

describe("loadConfig", () => {
	it("starts demo mode with no GitHub variable and the runbook defaults", () => {
		const config = loadConfig({ RADAR_DEMO: "1" }, noFile);
		expect(config).toMatchObject({
			mode: "demo",
			org: "acme",
			port: 8080,
			baseUrl: "http://localhost:8080",
			timeZone: "UTC",
			priorityLabels: ["priority", "urgent", "hotfix"],
			botLogins: ["renovate", "dependabot", "github-actions"],
			repoDenylist: [],
			helpWantedAfterBusinessHours: 24,
			reconcileSeconds: 300,
			fullSweepEvery: 12,
			dataDir: "./data",
			webDist: "packages/web/dist",
			demoIntervalSeconds: 8,
		});
		expect(config.sessionSecret).toHaveLength(64);
	});

	it("runs the demo against its simulated organization whatever RADAR_ORG says, since the board holds only that organization's pull requests", () => {
		expect(loadConfig({ RADAR_DEMO: "1", RADAR_ORG: "globex" }, noFile).org).toBe("acme");
	});

	it("makes a new session secret at each demo start, ignoring RADAR_SESSION_SECRET", () => {
		const shared = "a".repeat(64);
		const first = loadConfig({ RADAR_DEMO: "1", RADAR_SESSION_SECRET: shared }, noFile).sessionSecret;
		const second = loadConfig({ RADAR_DEMO: "1", RADAR_SESSION_SECRET: shared }, noFile).sessionSecret;
		expect(first).not.toBe(shared);
		expect(second).not.toBe(first);
		expect(loadConfig({ RADAR_DEMO: "1", RADAR_SESSION_SECRET: "short" }, noFile).mode).toBe("demo");
	});

	it("reads GitHub mode and strips the trailing slash from the base URL", () => {
		const config = loadConfig({ ...GITHUB_ENV, RADAR_REPO_DENYLIST: "sandbox, scratch", GITHUB_INSTALLATION_ID: "42" }, noFile);
		expect(config.mode).toBe("github");
		if (config.mode !== "github") return;
		expect(config.baseUrl).toBe("https://radar.example.com");
		expect(config.rerequestEnabled).toBe(false);
		expect(config.repoDenylist).toEqual(["sandbox", "scratch"]);
		expect(config.github.installationId).toBe(42);
		expect(config.github.privateKeyPem).toBe("-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----");
	});

	it("reads the private key from GITHUB_APP_PRIVATE_KEY_FILE, and prefers the file when both are set", () => {
		const { GITHUB_APP_PRIVATE_KEY: _key, ...env } = GITHUB_ENV;
		const config = loadConfig({ ...env, GITHUB_APP_PRIVATE_KEY_FILE: "/secrets/key.pem" }, (path) => `pem from ${path}`);
		expect(config.mode === "github" && config.github.privateKeyPem).toBe("pem from /secrets/key.pem");
		const both = loadConfig({ ...GITHUB_ENV, GITHUB_APP_PRIVATE_KEY_FILE: "/secrets/key.pem" }, (path) => `pem from ${path}`);
		expect(both.mode === "github" && both.github.privateKeyPem).toBe("pem from /secrets/key.pem");
	});

	it("reads every credential from its *_FILE, trimming the trailing newline a mounted secret carries", () => {
		const files: Record<string, string> = {
			"/secrets/github/GITHUB_APP_ID": "123\n",
			"/secrets/github/GITHUB_APP_CLIENT_ID": "Iv1.abc\n",
			"/secrets/github/GITHUB_APP_CLIENT_SECRET": "client-secret\n",
			"/secrets/github/GITHUB_APP_PRIVATE_KEY": "a pem\n",
			"/secrets/github/GITHUB_WEBHOOK_SECRET": "hook-secret\n",
			"/secrets/session/RADAR_SESSION_SECRET": `${"b".repeat(64)}\n`,
		};
		const config = loadConfig(
			{
				RADAR_ORG: "acme",
				RADAR_BASE_URL: "https://radar.example.com",
				GITHUB_APP_ID_FILE: "/secrets/github/GITHUB_APP_ID",
				GITHUB_APP_CLIENT_ID_FILE: "/secrets/github/GITHUB_APP_CLIENT_ID",
				GITHUB_APP_CLIENT_SECRET_FILE: "/secrets/github/GITHUB_APP_CLIENT_SECRET",
				GITHUB_APP_PRIVATE_KEY_FILE: "/secrets/github/GITHUB_APP_PRIVATE_KEY",
				GITHUB_WEBHOOK_SECRET_FILE: "/secrets/github/GITHUB_WEBHOOK_SECRET",
				RADAR_SESSION_SECRET_FILE: "/secrets/session/RADAR_SESSION_SECRET",
			},
			(path) => files[path] ?? noFile(path),
		);
		expect(config.mode).toBe("github");
		if (config.mode !== "github") return;
		expect(config.github).toMatchObject({ appId: "123", clientId: "Iv1.abc", clientSecret: "client-secret", webhookSecret: "hook-secret", privateKeyPem: "a pem" });
		expect(config.sessionSecret).toBe("b".repeat(64));
	});

	it("names each missing variable, treating an empty value as missing", () => {
		const { GITHUB_APP_ID: _id, ...env } = GITHUB_ENV;
		const load = () => loadConfig({ ...env, GITHUB_WEBHOOK_SECRET: "" }, noFile);
		expect(load).toThrow(ConfigError);
		expect(load).toThrow(/GITHUB_APP_ID or GITHUB_APP_ID_FILE is required/);
		expect(load).toThrow(/GITHUB_WEBHOOK_SECRET or GITHUB_WEBHOOK_SECRET_FILE is required/);
	});

	it("names a missing private key and an unreadable key file", () => {
		const { GITHUB_APP_PRIVATE_KEY: _key, ...env } = GITHUB_ENV;
		expect(() => loadConfig(env, noFile)).toThrow("GITHUB_APP_PRIVATE_KEY or GITHUB_APP_PRIVATE_KEY_FILE is required");
		expect(() => loadConfig({ ...env, GITHUB_APP_PRIVATE_KEY_FILE: "/nope" }, noFile)).toThrow("/nope could not be read (ENOENT)");
	});

	it("rejects malformed values by name without echoing them", () => {
		const load = () => loadConfig({ ...GITHUB_ENV, PORT: "eighty", RADAR_TIME_ZONE: "Mars/Olympus", RADAR_SESSION_SECRET: "short" }, noFile);
		expect(load).toThrow(/PORT must be a number/);
		expect(load).toThrow(/RADAR_TIME_ZONE must be an IANA time zone/);
		expect(load).toThrow(/RADAR_SESSION_SECRET must be at least 32 characters/);
		expect(load).not.toThrow(/short/);
	});

	it("turns demo autoplay off with an interval of zero", () => {
		expect(loadConfig({ RADAR_DEMO: "1", RADAR_DEMO_INTERVAL_SECONDS: "0", PORT: "8791" }, noFile)).toMatchObject({
			demoIntervalSeconds: 0,
			baseUrl: "http://localhost:8791",
		});
	});
});
