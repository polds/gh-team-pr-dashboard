import { useEffect, useId, useRef, useState } from "react";
import type { AgentTokenResponse } from "@radar/core";
import { claudeCodeCommand, mcpServersJson } from "../agentSnippets.ts";
import { createAgentToken, endAgentTokens } from "../api.ts";
import { CheckIcon, CopyIcon, CrossIcon, PlugIcon } from "./icons.tsx";

type Step = { kind: "idle" } | { kind: "creating" } | { kind: "failed"; message: string } | { kind: "created"; agent: AgentTokenResponse };

type Ending = { kind: "idle" } | { kind: "confirming" } | { kind: "ending" } | { kind: "ended" } | { kind: "failed"; message: string };

const COPIED_MS = 2000;

export function AgentConnect({ onSignedOut }: { onSignedOut(): void }) {
	const [open, setOpen] = useState(false);
	const button = useRef<HTMLButtonElement>(null);
	return (
		<>
			<button
				ref={button}
				type="button"
				className="button button-quiet"
				aria-haspopup="dialog"
				aria-label="Connect an agent"
				title="Connect an agent"
				data-testid="agent-connect-button"
				onClick={() => setOpen(true)}
			>
				<PlugIcon />
				<span className="agent-connect-label">Connect an agent</span>
			</button>
			{open && (
				<AgentDialog
					onSignedOut={onSignedOut}
					onClose={() => {
						setOpen(false);
						button.current?.focus();
					}}
				/>
			)}
		</>
	);
}

function AgentDialog({ onClose, onSignedOut }: { onClose(): void; onSignedOut(): void }) {
	const dialogRef = useRef<HTMLDialogElement>(null);
	const onCloseRef = useRef(onClose);
	const pressBeganOnBackdrop = useRef(false);
	const [step, setStep] = useState<Step>({ kind: "idle" });
	const titleId = useId();
	const aboutId = useId();

	useEffect(() => {
		onCloseRef.current = onClose;
	}, [onClose]);

	useEffect(() => {
		const dialog = dialogRef.current;
		if (dialog === null) return;
		dialog.showModal();
		const closed = () => onCloseRef.current();
		dialog.addEventListener("close", closed);
		return () => {
			dialog.removeEventListener("close", closed);
			if (dialog.open) dialog.close();
		};
	}, []);

	const create = async () => {
		setStep({ kind: "creating" });
		const result = await createAgentToken();
		switch (result.kind) {
			case "ok":
				setStep({ kind: "created", agent: result.agent });
				return;
			case "signed_out":
				onSignedOut();
				return;
			case "failed":
				setStep({ kind: "failed", message: result.message });
				return;
			default: {
				const unhandled: never = result;
				return unhandled;
			}
		}
	};

	return (
		<dialog
			ref={dialogRef}
			className="agent-dialog"
			data-testid="agent-dialog"
			aria-labelledby={titleId}
			aria-describedby={aboutId}
			onPointerDown={(event) => {
				pressBeganOnBackdrop.current = event.target === dialogRef.current;
			}}
			onClick={(event) => {
				if (pressBeganOnBackdrop.current && event.target === dialogRef.current) dialogRef.current.close();
			}}
		>
			<div className="agent-dialog-inner">
				<div className="agent-dialog-top">
					<h2 id={titleId}>Connect an agent</h2>
					<button type="button" className="icon-button" aria-label="Close" onClick={() => dialogRef.current?.close()}>
						<CrossIcon size={16} />
					</button>
				</div>
				<div id={aboutId} className="agent-about">
					<p>The agent gets read-only access to the board as you, for 30 days. It cannot approve, comment, or merge.</p>
					<p className="hint">Radar keeps no copy of the token, and signing out does not end it. Keep it as safe as a password.</p>
				</div>
				{step.kind === "created" ? (
					<Created agent={step.agent} />
				) : (
					<div className="agent-create">
						<button type="button" className="button button-primary" data-testid="agent-token-create" disabled={step.kind === "creating"} onClick={create}>
							{step.kind === "creating" ? "Creating token…" : "Create token"}
						</button>
						{step.kind === "failed" && (
							<p className="notice" role="alert">
								No token was created. {step.message}
							</p>
						)}
					</div>
				)}
				{step.kind !== "created" && <EndTokens onSignedOut={onSignedOut} />}
			</div>
		</dialog>
	);
}

function EndTokens({ onSignedOut }: { onSignedOut(): void }) {
	const [ending, setEnding] = useState<Ending>({ kind: "idle" });

	const end = async () => {
		setEnding({ kind: "ending" });
		const result = await endAgentTokens();
		switch (result.kind) {
			case "ok":
				setEnding({ kind: "ended" });
				return;
			case "signed_out":
				onSignedOut();
				return;
			case "failed":
				setEnding({ kind: "failed", message: result.message });
				return;
			default: {
				const unhandled: never = result;
				return unhandled;
			}
		}
	};

	return (
		<div className="agent-section agent-end">
			<h3>Stop your agents</h3>
			{ending.kind === "ended" ? (
				<p role="status" data-testid="agent-tokens-ended">
					Every token you created before now has stopped working. Create a token to connect an agent again.
				</p>
			) : ending.kind === "confirming" || ending.kind === "ending" ? (
				<>
					<p>Every agent you connected stops working until you give it a new token. Other people's agents keep working.</p>
					<div className="agent-end-actions">
						<button type="button" className="button button-primary" data-testid="agent-tokens-end-confirm" disabled={ending.kind === "ending"} onClick={end}>
							{ending.kind === "ending" ? "Ending tokens…" : "End my tokens"}
						</button>
						<button type="button" className="button button-quiet" disabled={ending.kind === "ending"} onClick={() => setEnding({ kind: "idle" })}>
							Cancel
						</button>
					</div>
				</>
			) : (
				<>
					<p className="hint">Lost a token, or done with an agent? End every token you created. Radar cannot end only one.</p>
					<div className="agent-end-actions">
						<button type="button" className="button" data-testid="agent-tokens-end" onClick={() => setEnding({ kind: "confirming" })}>
							End my agent tokens
						</button>
					</div>
					{ending.kind === "failed" && (
						<p className="notice" role="alert">
							Your tokens may still work. {ending.message}
						</p>
					)}
				</>
			)}
		</div>
	);
}

function Created({ agent }: { agent: AgentTokenResponse }) {
	const expires = new Intl.DateTimeFormat(undefined, { dateStyle: "long" }).format(new Date(agent.expiresAt));
	return (
		<>
			<div className="agent-section">
				<h3>Your token</h3>
				<p className="hint">
					Copy it now. Radar shows it only once. It stops working on <time dateTime={agent.expiresAt}>{expires}</time>.
				</p>
				<div className="secret-row">
					<code className="secret" data-testid="agent-token-value">
						{agent.token}
					</code>
					<CopyButton text={agent.token} what="token" autoFocus />
				</div>
			</div>
			<div className="agent-section">
				<h3>Claude Code</h3>
				<p className="hint">Run this in a terminal.</p>
				<Snippet text={claudeCodeCommand(agent)} what="Claude Code command" testId="agent-snippet-claude" />
			</div>
			<div className="agent-section">
				<h3>Other MCP clients</h3>
				<p className="hint">
					Add this to the client's <code>mcpServers</code> settings.
				</p>
				<Snippet text={mcpServersJson(agent)} what="JSON settings" testId="agent-snippet-json" />
			</div>
		</>
	);
}

function Snippet({ text, what, testId }: { text: string; what: string; testId: string }) {
	return (
		<div className="secret-row">
			<pre className="secret" data-testid={testId}>
				<code>{text}</code>
			</pre>
			<CopyButton text={text} what={what} />
		</div>
	);
}

function CopyButton({ text, what, autoFocus = false }: { text: string; what: string; autoFocus?: boolean }) {
	const [outcome, setOutcome] = useState<"idle" | "copied" | "failed">("idle");

	useEffect(() => {
		if (outcome === "idle") return;
		const timer = setTimeout(() => setOutcome("idle"), COPIED_MS);
		return () => clearTimeout(timer);
	}, [outcome]);

	const copy = async () => {
		try {
			await navigator.clipboard.writeText(text);
			setOutcome("copied");
		} catch {
			setOutcome("failed");
		}
	};

	return (
		<span className="copy">
			<button type="button" className="button" aria-label={`Copy ${what}`} autoFocus={autoFocus} onClick={copy}>
				{outcome === "copied" ? <CheckIcon /> : <CopyIcon />}
				<span>{outcome === "copied" ? "Copied" : "Copy"}</span>
			</button>
			<span className={outcome === "failed" ? "copy-failed" : "sr-only"} role="status">
				{outcome === "copied" ? `Copied the ${what}.` : outcome === "failed" ? "The browser blocked copying. Select the text and copy it." : ""}
			</span>
		</span>
	);
}
