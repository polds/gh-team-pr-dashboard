# PR Review Radar design

This document explains the design of PR Review Radar and answers the open questions in the [project brief](./brief.txt). Read the [spike](./spike.md) first. It says why the tool exists and what GitHub already covers.

## What the system does

Radar shows every open pull request in one GitHub organization on one shared board. For each pull request it derives one state and the people who need to act. The board updates in every open browser within seconds of a GitHub event.

Radar never reviews, comments, approves, or merges. The one write to GitHub is a re-request of review that the pull request author starts.

## Two shapes considered

| | Shape A: apply webhook payloads | Shape B: webhook as a hint |
|---|---|---|
| Flow | Each webhook payload mutates a stored pull request record. A reconcile job repairs drift. | Each webhook marks one pull request dirty. The server refetches that pull request with one GraphQL query and derives its state from the result. |
| Code paths that build state | Two. The webhook mapper and the reconcile mapper must agree. | One. The webhook path and the reconcile path call the same fetch and the same `derive`. |
| Out-of-order or duplicate delivery | Needs ordering and deduplication logic. | Harmless. A refetch reads the current truth. |
| Data the payload lacks | `reviewDecision`, `mergeStateStatus`, and thread resolution are not in most payloads, so extra fetches are needed anyway. | Not a problem. |
| Storage | A database of pull request records. | An in-memory map that the reconcile sweep rebuilds on start. |
| API cost | Lowest. | One GraphQL request per pull request per burst of events. |

Radar uses shape B. Each piece of state has one owner. GitHub owns pull request facts. `derive` owns the state. The server owns only what GitHub cannot tell it, which is listed in [What the server stores](#what-the-server-stores).

## Architecture

```
GitHub ──webhook──▶ /webhooks/github ──▶ dirty queue (debounce per PR)
   ▲                                        │
   │ GraphQL (installation token)           ▼
   └──────────────── fetch snapshot ◀── refresher ◀── reconcile sweep (every 5 min, and on start)
                                            │
                                            ▼
                                derive(snapshot, context)  pure function
                                            │
                                            ▼
                                 board (in-memory cards) ──diff──▶ SSE hub ──▶ browsers
                                 │                                     ▲
                                 │    presence (in-memory, opt-in) ────┘
                                 │
                                 └──▶ SETS, read on each request ──▶ /mcp (agent token) ──▶ agents
```

The repository has three packages.

- `packages/core` holds the domain. It has no dependencies and no I/O. It contains the snapshot types, `derive`, the card ordering, the Mine filter, the help-wanted rule, the notification rules, the pull request sets that agents ask for (`SETS`), and `explain`, which words the reasons for the board and for agents.
- `packages/server` holds the GitHub App client, the webhook receiver, the reconcile sweep, the SSE hub, the session and OAuth code, presence, the agent token, the `/mcp` endpoint, and a demo source.
- `packages/web` holds the React board.

### Ingest

The webhook receiver verifies the `X-Hub-Signature-256` header, then maps the event to pull request references.

| Event | How it maps to a pull request |
|---|---|
| `pull_request`, `pull_request_review`, `pull_request_review_comment`, `pull_request_review_thread` | The payload names the repository and the pull request number. |
| `check_suite`, `check_run` | The payload lists `pull_requests`. For a fork the list is empty, so the receiver falls back to the head SHA. |
| `status` | The payload has a commit SHA. The board keeps an index from head SHA to pull request. |

An event that maps to no known pull request is dropped. The reconcile sweep covers the loss.

The refresher waits 1.5 seconds after the last hint for a pull request, and never more than 5 seconds after the first, then fetches. A burst of 30 `check_run` events costs one request.

The reconcile sweep pages through every repository in the installation and lists its open pull requests with a few cheap fields: `updatedAt`, the head commit, the draft flag, the review decision, mergeability, the merge state, the review request count, and the check rollup. Together they form a fingerprint. The sweep fetches the full snapshot, with the same GraphQL fragment as the refresher, only for a pull request that is new or whose fingerprint moved. Every twelfth sweep (`RADAR_FULL_SWEEP_EVERY`) fetches every open pull request, which catches any change the cheap fields do not show. A pull request that the board holds and the sweep did not see gets one direct refetch, which finds it merged or closed. Running the sweep twice gives the same board, and the second run fetches nothing.

### Push to browsers

The server pushes over Server-Sent Events. The browser needs server-to-client push only. Its few writes are plain `POST` requests. SSE reconnects on its own and passes through the GKE ingress without WebSocket settings.

The browser loads `GET /api/board`, then applies `card` and `remove` events from `GET /api/events`. After a reconnect the browser loads the board again, so a missed event cannot leave the page stale.

## The state engine

`derive(snapshot, context)` is a pure function. The snapshot is one pull request as GitHub describes it now. The context holds team membership and the author signal described in [Author confirm and nudge](#author-confirm-and-nudge).

### Step 1: one status per reviewer

Radar first gives each human reviewer one status. A reviewer is anyone with a pending review request, a submitted review, or a review thread. The pull request author and bots are never reviewers.

| Reviewer status | Rule, first match wins | Ball is with |
|---|---|---|
| `requested` | The reviewer has a pending review request. A re-request after an earlier review also lands here. | Reviewer |
| `approval_dismissed` | The reviewer's latest decisive review is `DISMISSED`. | Reviewer |
| `approved` | The reviewer's latest decisive review is `APPROVED`. | Nobody |
| `feedback_outstanding` | The reviewer has feedback that the author has not addressed. See below. | Author |
| `feedback_addressed` | The reviewer gave feedback, and the heuristic says that the author addressed it. | Reviewer |
| `commented` | The reviewer left a comment-only review and started no thread. | Reviewer |

A decisive review is `APPROVED`, `CHANGES_REQUESTED`, or `DISMISSED`.

A reviewer has feedback when the latest decisive review is `CHANGES_REQUESTED`, or when the reviewer started at least one review thread and has not approved. The second case matters because many reviewers leave comments and never click **Request changes**. GitHub's `reviewDecision` ignores that flow.

A thread is addressed when it is resolved, or when the pull request author wrote its last comment. A thread that is unresolved and outdated counts as addressed at reduced confidence, and only while nobody has commented on it since the head commit. A reviewer who replies on an outdated thread after the push reopens it.

The feedback from one reviewer is addressed when both of these hold:

- Every thread that the reviewer started is addressed.
- The author did something after the review. For a `CHANGES_REQUESTED` review, the head commit differs from the commit that the review was submitted on. For comment-only feedback, a new commit or a reply is enough, and so is every thread being resolved.

### Step 2: fold reviewer statuses into one state

The first matching row wins.

| # | Condition | State | Court |
|---|---|---|---|
| 1 | Merged | `merged` | Nobody |
| 2 | Closed without merge | `closed` | Nobody |
| 3 | Draft | `draft` | Author |
| 4 | Any reviewer has a `CHANGES_REQUESTED` review that is `feedback_outstanding`, or `reviewDecision` is `CHANGES_REQUESTED` and no reviewer's change request is in the data | `changes_requested` | Author |
| 5 | The pull request is not approved, and any reviewer is `feedback_outstanding` from comment threads | `changes_requested` | Author |
| 6 | `reviewDecision` is `CHANGES_REQUESTED`, and every reviewer who requested changes is `feedback_addressed` or `requested` | `likely_ready_for_rereview` if any is `feedback_addressed`, otherwise `in_review` | Reviewers |
| 7 | The pull request is approved and has no merge blocker | `ready_to_merge` | Author, or CI when the pull request is in the merge queue |
| 8 | The pull request is approved and has a merge blocker | `approved_blocked` | From the blocker table |
| 9 | At least one approval exists, and `reviewDecision` is `REVIEW_REQUIRED` | `approved_blocked` | Reviewers |
| 10 | Any reviewer is `feedback_addressed` | `likely_ready_for_rereview` | Reviewers |
| 11 | Any reviewer has reviewed or commented | `in_review` | Reviewers |
| 12 | Otherwise | `needs_review` | Reviewers |

A pull request is approved when `reviewDecision` is `APPROVED`. When the base branch requires no review, `reviewDecision` is null, and one approval with no outstanding feedback counts as approved.

Rows 4 and 5 come before every reviewer court, so a pull request never sits with reviewers while one reviewer's feedback waits on the author. Row 5 catches two cases that the later rows would hide. In the first, one reviewer's change request was re-requested and another reviewer's threads are still open. In the second, the pull request has one approval, needs another, and a reviewer's threads are still open. Open comment threads do not hold back a pull request that GitHub reports as approved. It goes to row 7 or 8.

A `changes_requested` pull request can wait on both sides. The author has feedback to address, and a reviewer or a team still has a pending review request. `derive` then adds the reason `review_also_pending`, which names those reviewers and teams. It covers every pending request. A reviewer or team asked for the first time reads as "a review". A reviewer who reviewed before and was asked again reads as "another review", which matches "Asked to review again" in the reviewer list. The author can address the feedback now or wait for the other review.

Row 9 covers a dismissed approval and a second required approval that is still missing. Its blocker is `approval_dismissed` when a reviewer's approval was dismissed, and `review_missing` otherwise.

Merge blockers for rows 7 and 8:

| Blocker | Signal | Court |
|---|---|---|
| `conflicts` | `mergeable` is `CONFLICTING` | Author |
| `ci_failing` | A required check failed. When Radar cannot tell which checks are required, any failed check counts. | Author |
| `behind` | `mergeStateStatus` is `BEHIND` | Author |
| `threads_unresolved` | `mergeStateStatus` is `BLOCKED`, no other blocker or running required check explains it, and unresolved threads exist | Author |
| `blocked_other` | `mergeStateStatus` is `BLOCKED` and neither a blocker above nor a running required check explains it | Author |
| `ci_pending` | A required check is still running, and no other blocker exists | CI |

A check that ran more than once on the head commit counts once, by its newest run, as on GitHub's pull request page. A check run is the same check when its name, its workflow, and the event that started the workflow match, so a run that a re-run or a concurrency group replaced never counts as failed.

### Who needs to act

Each derived state carries a list of actors. An actor is a login, a role, and the route by which the pull request reached that person.

- In an author court, the actor is the author. A reviewer or a team with a pending review request stays an actor as well, so a request never drops out of that person's Mine because someone else requested changes first.
- In a reviewer court, the actors are the reviewers whose status puts the ball with them.
- A team request makes every member of the team an actor with the route `team`.
- In a CI court, the list holds only reviewers and teams with a pending request.
- A draft asks nothing of reviewers. Its only actor is the author.

Mine is this list filtered to the signed-in user. Mine has no data model of its own.

### Explaining the state

`derive` returns a list of typed reasons with every state. The card renders them as sentences, for example "octocat requested changes 2 days ago", "3 commits since that review", and "4 of 4 threads resolved or answered". A card that carries `review_also_pending` says "Also waiting on a review from octocat", or "Also waiting on another review from octocat" after a re-request. The card then has a second turn line that names the other side. The author and a bystander read "Also with reviewers" under "Your move" or "With the author". A requested reviewer reads "Also with the author" under "Your move". Neither line wraps, so the card is one line taller at every width. The detail panel reads "With the author and reviewers". A `likely_ready_for_rereview` card always shows its reasons, a **Heuristic** label, and a confidence. Confidence is `high` when every thread is resolved or answered. Confidence is `medium` when the change request had no threads, or when a thread counts only because it is outdated.

### Author confirm and nudge

The author of a pull request can send one of two signals from the card.

- **Ready for another look.** When the GitHub App has the write permission, Radar calls GitHub's re-request endpoint with the author's own user token. GitHub then reports a pending request, and the state becomes `in_review` with no heuristic. Without the write permission, Radar stores the signal and shows the card as `likely_ready_for_rereview` with the reason "the author says it is ready". While the signal holds, the author's card says that it is marked ready on Radar only and that GitHub sends reviewers no notice. It offers only **Not ready yet**.
- **Not ready yet.** Radar stores the signal against the current head SHA. The card returns to `changes_requested`. The next push clears the signal.

A stored "ready" signal carries the time the author sent it. It stops covering a reviewer who requests changes again or comments on a thread after that time, so the card returns to the author. The author can send the signal again.

### Time in state

`derive` estimates when the pull request entered its state from GitHub timestamps: the review time, the head commit time, the last author reply, the check completion time, and the ready-for-review time. An estimate needs no stored history, so a restart loses nothing.

GitHub does not timestamp everything. It does not say when a thread was resolved or when a conflict appeared. When the running server sees a pull request change state, it records the time it saw the change and uses that time in place of the estimate.

## What the server stores

The server writes one small JSON file on a persistent volume.

- The author signals, keyed by pull request and head SHA.
- The observed state-entry time for each open pull request.
- Two counters for the heuristic: confirmed and rejected.
- For each person who ended their agent tokens, the time of the last end. Radar forgets a time that is older than 30 days the next time anyone ends tokens. See [Ending agent tokens](#ending-agent-tokens).
- For each pull request, the head SHA at which its one heuristic outcome was counted. A card counts at most once per head, across restarts. The record goes when the head moves or the pull request leaves the board.

The file holds no history. The one thing it holds about a person is the time they last ended their agent tokens. Sessions live in an encrypted cookie. The server stores no agent token. Each token carries its login, creation time, and expiry inside its own encryption. The `/mcp` membership answers live in memory for at most an hour. Notification rules and the presence switch live in the browser's local storage. Losing the file costs the author signals, makes time-in-state fall back to the estimate, and lets an agent token that its person ended work again until it expires.

The server runs as one replica, because the board lives in memory. A second replica would need a shared event bus. A team-sized tool does not need one.

## Board rules

**Lanes.** The board has one lane per open state. Drafts and bot pull requests sit in two collapsed groups. A merged or closed pull request stays visible for 15 minutes, then leaves.

**Order within a lane.** Two rules, in this order:

1. A pull request with a priority label comes first. The label list is configuration. The default is `priority`, `urgent`, and `hotfix`.
2. The pull request that has waited longest in its state comes next.

**Help wanted.** A pull request appears in the help-wanted lane when it has waited on reviewers for more than one business day and is not a draft or a bot pull request. The lane suggests up to three people who can help. The suggestions come from people who reviewed earlier pull requests that touched the same paths in the same repository, and from the members of a requested team. The lane shows names only. It shows no counts.

**Celebrate.** When a review moves a pull request out of a reviewer court, every open board shows a short "unblocked" notice. Radar does not store it.

**What Radar leaves out on purpose.** No per-person totals, no review-time ranking, no list of pull requests grouped by the person who is "blocking". The server keeps no state history, so nobody can build such a report from Radar's data later.

## Presence

Presence is off until the user turns it on. When it is on, the browser sends a heartbeat every 20 seconds with the pull request whose details are open, if any. The server holds presence in memory and drops an entry 45 seconds after the last heartbeat. When presence is off, the browser sends nothing, and the server knows nothing about that user's viewing.

## Notifications

Notifications are off until the user turns them on, and the browser asks for permission only at that moment. The open tab raises them with the browser Notification API when a pull request enters the user's court. Radar uses no push service, so a notification needs an open tab. Web Push would deliver with the tab closed, but it routes through the browser vendor's push service and needs stored subscriptions. That is deferred.

The rules are a pure function in `packages/core`.

- Notify only when the pull request newly waits on me.
- Team requests notify only when the user opts in.
- Heuristic states notify only when the user opts in.
- Quiet hours hold notifications and deliver one summary when quiet hours end.
- Digest mode batches notifications and delivers one summary per interval.

## Agents

An agent can ask Radar for one of the sets of pull requests that the board already shows, for the person it acts for. For example, it asks what waits on that person's review. It gets the same pull requests as the person's Mine section, in the same order, with the reasons that the cards show. Then it does the work with its own GitHub tools.

The endpoint is `/mcp` on the Radar server. It speaks the Model Context Protocol over Streamable HTTP and offers one tool, `radar_pull_requests`. The tool takes `set`, the name of a set, and `limit`, the most pull requests to return. The limit defaults to 20 and is at most 100. The answer names the viewer, gives `total`, the size of the whole set, and lists the pull requests. Each pull request carries its repository, number, title, URL, author, state, whole hours in the state, and the reasons in the card's words. Optional fields name the failing checks, the team or code owner route of the viewer's review request, a priority label, a bot author, and a merge that needs no help because the pull request is in the merge queue or has auto-merge on. A `likely_ready_for_rereview` pull request carries its confidence, so an agent can tell the guess from a fact.

The unit tests connect a client of the 2026-07-28 revision of the protocol and a client of a 2025 revision.

### The endpoint only reads

GitHub stays the review tool. The one tool carries the `readOnlyHint` annotation and changes nothing. An agent that should merge a pull request, push a fix, or leave a review does it with its own GitHub tools and its own GitHub credentials. Radar tells it which pull request and why. The tool description and the server's instructions both tell the agent so.

### How a person connects an agent

A signed-in person clicks **Connect an agent** in the header, then **Create token**. The dialog shows the token once, with a `claude mcp add` command for Claude Code and an `mcpServers` entry for other clients. Both carry the board's `/mcp` URL and the token. Radar creates nothing before the click, and closing the dialog drops the token. The runbook section [Connect an agent](./runbook.md#connect-an-agent) has the steps.

### The agent token

A token is `radar_agent_` followed by a sealed value. The prefix lets a person and a secret scanner recognize it.

- It holds a login, the time it was created, and an expiry, and nothing else. It holds no GitHub token, so the agent can read the board and write nowhere.
- It lasts 30 days. The lifetime is a constant, `AGENT_TOKEN_DAYS` in `packages/server/src/agent.ts`, not a setting. The repository owner chose 30 days on 2 December 2026.
- It is sealed with AES-256-GCM under its own key, which HKDF derives from the session secret, the purpose, and the mode. A token never opens as a session cookie, a session cookie never opens `/mcp`, and a token made in demo mode never opens a server in GitHub mode.
- The server stores no token and no list of tokens. It stores one time for each person who ends their tokens. [Ending agent tokens](#ending-agent-tokens) explains.
- In GitHub mode, `/mcp` asks GitHub with the installation token whether the login is still a member of the organization, and trusts each answer for at most an hour. A person who leaves the organization loses agent access within the hour. A failed check is not cached, and the request gets `503`. Demo mode has no organization and checks nothing.
- Signing out of the board does not end a token. A person ends their own tokens in the dialog. Rotating the session secret ends every token, and it signs everyone out of the board too.

### Ending agent tokens

A person can end every agent token that they created. Radar cannot end only one of them.

Four things end a token.

- Its person clicks **End my agent tokens** in the "Connect an agent" dialog and confirms. Every token that the person created up to that moment gets `401` from `/mcp`. Other people's tokens stay. A token that the person creates afterwards works.
- The token expires, 30 days after a person created it.
- The person leaves the organization. `/mcp` refuses the token within the hour.
- An operator changes the session secret. Every token ends, and everyone is signed out of the board. The runbook section [End every agent token](./runbook.md#end-every-agent-token) has the steps.

The first one works like this.

- A token carries the time it was created, sealed with its login and expiry.
- `POST /api/agent-token/end-all` stores the current time for the signed-in person in the state file. Only a session can call it. An agent token cannot.
- The `/mcp` gate refuses a token that was created at or before the stored time. A token created before an end in the same millisecond is ended. A token created after an end is never tied with it, because Radar stamps it one millisecond later when the clock has not moved.
- The stored time is keyed by the login in lower case. GitHub logins ignore case, so a person who changes the case of their login still ends the tokens they created under the old spelling.
- The store writes the time to the file at once, without its usual one-second delay. A crash right after the click cannot bring the tokens back. When the write fails, the route answers `503` and the dialog says that the tokens may still work.
- Radar forgets a stored time once it is older than 30 days, the next time anyone ends tokens. Every token that the time covered has expired by then. To keep that true, the gate also refuses a token whose life is longer than `AGENT_TOKEN_DAYS`. A later release that shortens the lifetime therefore takes effect at once.

The cost is state. The state file holds one time for each person who ended tokens. If the file is lost, the times go with it, and a token that a person ended works again until it expires. After losing the file, change the session secret. A release installed with `persistence.enabled=false` loses the file at every pod restart, so there an end holds only until the next restart. Demo mode keeps the times in memory, so a restart loses them, and a restart also makes a new session secret.

Radar still cannot end one token and keep the person's others. The repository owner accepted that on 2 December 2026. Ending one token needs an id in each token and a list of ended ids, and choosing one needs a record of every token created. Revisit the decision when one of these becomes true.

- People run several agents each, and ending all of them to stop one costs too much.
- A token can do more than read.

### The sets

The first five sets depend on the person in the token. The lane sets are the shared board, the same for every person. Each list sorts in the board order, a priority label first and then the longest wait in the state. A set that joins two lists keeps them in the order that the table gives.

| Set | Rule | Source |
|---|---|---|
| `needs_my_review` | Mine's "Waiting on you" list, then its "Requested of your team" list. The first holds pull requests that wait on the viewer directly. The second holds those that reach the viewer only through a team request. | Mine |
| `my_turn` | Mine's "Your pull requests: your move" list. It holds the viewer's open pull requests, drafts left out, on which the viewer is an actor. | Mine |
| `waiting_on_others` | Mine's "Your pull requests: waiting on others" list. It holds the viewer's open pull requests, drafts left out, on which the viewer is not an actor. | Mine |
| `my_failing_checks` | The viewer's pull requests that are not merged or closed and have at least one failing check, required or not. Drafts count. | New |
| `help_wanted` | The help-wanted lane, without the viewer's own pull requests. | The help-wanted rule. Leaving out the viewer's own is new. |
| `needs_review`, `in_review`, `changes_requested`, `likely_ready_for_rereview`, `approved_blocked`, `ready_to_merge` | The lane as the board shows it, then the bot pull requests in the same state from the bot group. | The lanes. Adding the bot pull requests is new. |

`npm run verify:demo` checks in a browser that `needs_my_review`, `my_turn`, and `waiting_on_others` match one demo person's Mine section item for item, and that `ready_to_merge` matches its lane after a demo step moves a card there.

### What the endpoint leaves out on purpose

- No query about another person. The viewer is the login in the token, and no set takes a login. An agent cannot ask for another person's Mine.
- No counts per person and no ranking. `total` is the size of the one set that the agent asked for.
- No unknown argument. The input is strict, so a call with an extra argument such as `login` gets an error. Without that rule the answer would look like an answer about that person.
- No subscription stream. Radar sends no notification, so a `subscriptions/listen` request gets an error and no stream stays open.
- No large request. `/mcp` refuses a body over 64 KiB with `413` before it reads the body. A batch of 100 tool calls, the most the SDK accepts, is about 20 KB.

### What the adversarial review of the endpoint changed

Two reviewers tried to break the endpoint and had to prove each finding with a run. They proved five distinct failures. Each one is fixed, and each fix has a test or an end-to-end check that failed first.

- A person with a valid token could crash the server. The SDK accepts a 4 MiB body and holds it twice, so 150 half-sent bodies passed the pod's 512 MiB limit. `/mcp` now caps the body at 64 KiB.
- Requests that arrived together each asked GitHub about membership. 5,000 requests from one token made 5,000 calls on the installation's REST budget. Requests for one login now share the check that is underway. Sharing also removes a race in which a slow, older "member" answer replaced a newer "not a member" answer.
- A token with a character added, such as a dot or `==`, still opened `/mcp`, because the decoder skipped the character. The sealed codec now opens only the exact text that it sealed. The session cookie uses the same codec and has the same fix.
- One person could hold every subscription stream that the SDK allows, 1,024 for the whole server, and a stream outlived its token. Radar now opens none.
- A drag that began inside the "Connect an agent" dialog and ended outside closed it and dropped the token. The dialog now closes only on a press that begins outside it.

The review also found two problems that the endpoint did not cause. `/api` had no cap on a request body either, and 70 half-sent 4 MB bodies under one session cookie raised the server's memory from 120 MB to 389 MB. `/api` now caps the body at 16 KiB, and the same run ends at 155 MB. The Helm chart did not restart the pod when only the session secret changed, so a new secret ended no token. The chart now stamps the pod with a checksum of that value.

A third reviewer attacked the end of tokens and proved three more failures, each fixed with a test that failed first. A token created just after an end, in the same millisecond, was dead for its whole life: 1,877 of 2,000 in a tight loop, and 32 of 500 against a running server. An end missed a token that was created under another case of the same login. A failed write of the state file still answered `204`.

The reviewers also tried these and did not break them: a session cookie, a demo token, an expired token, and a token in the query string against `/mcp`. An agent token against `/api`. 1,680 concurrent answers for six viewers, with none for the wrong viewer. Malformed JSON, deep nesting, oversized batches, and unknown methods.

### Where the endpoint runs

| | An HTTP route on the server | A stdio program that calls the server |
|---|---|---|
| Where it runs | In the Radar server, at `/mcp`. | On each person's machine. The agent starts it. |
| What it reads | The in-memory board, through `SETS`, which uses the board's own order. | `/api/board` over HTTP, so it needs its own credential for the board anyway. |
| What a person installs | Nothing. They paste a URL and a token. | A program on every machine, kept up to date. |

Radar uses the HTTP route. Both shapes need the agent's machine to reach the board, so the program adds an install and gains nothing.

### What the agent holds

| | A token that Radar makes | The person's GitHub token | MCP OAuth |
|---|---|---|---|
| What it can do | Read the board as one person. | Anything the person can do on GitHub. | Read the board as one person. |
| What Radar must build | Seal and open, and an hourly membership check. | A call to GitHub to learn who owns each token. Radar would hold a credential that can write on every request. | An OAuth authorization server in front of GitHub sign-in, with metadata, client registration, and token endpoints. |
| What a person does | Copies a token from the board every 30 days. | Makes a GitHub token and pastes it. | Signs in through the browser when the client asks. |

Radar makes its own token. It names one person, it cannot write to GitHub, and the server stores no token. The cost is that a person ends all of their tokens or none, and a copy step every 30 days. `/.well-known` answers `404`, so a client that probes for OAuth metadata after a `401` learns that Radar has none.

## Answers to the open questions

1. **GitHub App permissions.** The read-only set is Metadata read, Contents read, Pull requests read, Checks read, Commit statuses read, and organization Members read. Contents read is needed because GitHub's GraphQL API returns "Resource not accessible by integration" for any `Commit` object without it, and Radar reads the head commit's date and check rollup. Radar never reads code or `CODEOWNERS`. It needs no Administration permission, because `reviewDecision`, `mergeStateStatus`, and the required flag on each check already carry the branch protection result. The optional re-request needs Pull requests write. Ask the admins for the read-only set first. Add the write permission only if the team wants the one-click re-request. Without it the card links to GitHub.
2. **Auth.** Sign-in uses the GitHub App's own OAuth flow, so there is one credential set and no separate OAuth app. After sign-in the server checks organization membership with the installation token. A non-member gets a 403 page. The board checks at sign-in only, and a session lasts at most 8 hours, so a person who leaves the organization loses the board within 8 hours. The session keeps the user's GitHub token only when the one-click re-request is on, because nothing else needs it. An agent uses its own token, which a signed-in person creates on the board and which holds no GitHub token. `/mcp` checks that person's membership again at most once an hour, so the agent loses access within an hour of the person leaving. See [Agents](#agents).
3. **Hosting.** One Deployment with one replica on the existing GKE cluster, a 1 GiB volume, an internal ingress for the board, and a second ingress that exposes only `/webhooks/github` to GitHub. The Helm chart in `deploy/helm/pr-review-radar` installs all of it, and `docs/runbook.md` has the GKE values.
4. **Repository scope.** The scope is the set of repositories that the installation covers. Start with the whole organization, because the monorepo and the small repositories have the same problem. `RADAR_REPO_DENYLIST` removes noisy repositories. Archived repositories are skipped.
5. **Team and CODEOWNERS requests.** A team request shows for every member of the team in a separate "Requested of your team" list in Mine, below the direct requests. It does not notify unless the user opts in. When any member reviews, GitHub drops the team request and the entry leaves everyone's list. A code owner request carries a badge.
6. **Priority.** The two ordering rules above. A newcomer can say them in one breath: labelled first, then oldest first.
7. **History and time.** Radar keeps the current state and its entry time only. It keeps no history. The card shows calendar time. The help-wanted threshold counts business hours, Monday to Friday, in the configured time zone.
8. **Heuristic accuracy.** The target is 90 percent precision. Precision is the share of `likely_ready_for_rereview` cards that end in a re-review or an author confirmation, as opposed to an author "not ready yet". The server counts both outcomes in aggregate with no names. Until the count shows 90 percent over at least 50 cards, heuristic states stay out of notifications by default. They always show in Mine with the **Heuristic** label.

## What the adversarial review changed

Two reviewers tried to break the first build and had to prove each finding with a run. They proved 14 distinct failures. Each one is fixed. The 13 code fixes each have a test or an end-to-end check that failed first. The TLS fix is a manifest and runbook change with no automated test.

- Opt-outs now hold across tabs. Turning presence or notifications off in one tab stops every tab, because every tab reads the stored setting before it acts.
- An event stream ends when its session expires, and a tab whose stream is refused shows the sign-in screen.
- A demo session cannot open the real board. The cookie key is derived from the secret and the mode together.
- The webhook receiver refuses a body over 25 MB before it reads it, and drops any event for a repository outside the organization.
- Every connection that feeds the state is paged to its end: review threads, reviews, review requests, check contexts, and team members. A snapshot is never built from a truncated connection.
- A reviewer's newer feedback overrides the author's stored "ready" signal. A reply on an outdated thread after the push reopens it. A pending review request keeps its reviewer in Mine while another reviewer's change request waits on the author.
- A queued notification is dropped at delivery when the user has since opted out of its kind.
- The heuristic totals count one outcome for each pull request and head commit.
- Both ingresses serve HTTPS.

## Decisions to revisit

Each entry is a choice that works today and has a known cost. The linked section says what would change the answer.

- One agent token cannot be ended alone. A person ends all of theirs at once. See [Ending agent tokens](#ending-agent-tokens).
- An agent token lasts 30 days, a constant and not a setting. See [The agent token](#the-agent-token).
- Notifications need an open tab, because Web Push is deferred. See [Notifications](#notifications).

## What stays unproven

- Radar has not run against a real organization, or against GitHub at all. The nine GraphQL queries are validated against GitHub's public schema, and the pipeline is verified against a simulated source and a fake GitHub in tests. The first run against a real installation will show whether a GitHub App with only the listed permissions can read every selected field.
- CI installs the Helm chart on a kind cluster, and the image runs as a non-root user with a read-only root file system and a 512 MiB limit. Nobody has installed the chart on a GKE cluster, so the GKE-only resources (`BackendConfig`, `ManagedCertificate`, the two ingress classes) are rendered and never applied.
- The heuristic's precision is unmeasured until the team uses it.
- No MCP client other than the SDK's own, `@modelcontextprotocol/client`, has connected to `/mcp`. The unit tests and `npm run verify:demo` use it. Nobody has tried Claude Code or another agent against a running board.
- The GraphQL cost of a sweep is an estimate from GitHub's cost formula, not a measurement.
- The "Slack gets quieter" outcome in the brief needs a baseline count of review-request messages in the channel before rollout.
