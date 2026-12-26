# Understudy

**Your agent rehearses code and file changes in an isolated sandbox before it touches the real thing.**

Understudy is a personal agent built for Fly.io Hack-mas 2026. It lives on a Fly.io Sprite and works on your own files and small personal projects: notes, drafts, lists, uploaded text files, GitHub imports, and JavaScript modules with tests. When you ask it to change something, it never edits your real files first.

1. It saves a **checkpoint** of the desk — and on a Fly.io Sprite, also triggers `sprite-env checkpoints create` for a real Sprite disk checkpoint (shown as `Sprite v...`).
2. It creates an **understudy**: a disposable copy of the desk made from that checkpoint.
3. The understudy applies the edit **only inside that copy**. Free-form requests are planned by a live model through a **Sprites connector**, and GitHub reads go through the **GitHub connector**, so API keys stay in the connectors and never enter the Sprite.
4. When code files (`.mjs`/`.js`) are edited and `*.test.mjs` files exist, Understudy automatically runs `node --test` inside a **kernel-isolated Linux namespace sandbox** on the understudy copy.
5. **If tests fail, promotion is blocked** (HTTP `409 Conflict` and disabled in the UI) — the real desk stays untouched, and you can discard or click **Ask AI to fix** to iterate in a fresh rehearsal.
6. When verification passes, you can **promote** the rehearsal to the real desk (after one more checkpoint), **discard** it, or **restore** any earlier checkpoint.

## How execution isolation works

Code and tests run inside `lib/sandbox.mjs` using Linux kernel namespaces — never directly on the host filesystem or with network access:

- **Namespaces:** `unshare --user --map-root-user --mount --pid --fork --net --uts --ipc`
- **Filesystem root:** `chroot` into a temporary minimal root where **only** the understudy copy is mounted read-write at `/desk`. System directories (`/usr`, `/lib`, `/lib64`, `/bin`) are bind-mounted **read-only**. `/home/sprite/workspace` (the real desk) and `/.sprite/api.sock` do not exist inside the sandbox.
- **Capabilities dropped:** `setpriv --no-new-privs --inh-caps -all --ambient-caps -all --bounding-set -all` drops all Linux capabilities before executing user code.
- **Network disabled:** The empty `--net` namespace blocks all outbound connections, including `http://sprite.internal/v1/gateway`, so sandboxed code cannot exfiltrate data or abuse connectors.
- **Clean environment & timeout:** `env -i` strips all environment variables; a wall-clock timeout kills the entire process group if exceeded.
- **No fake isolation:** If `unshare`, `chroot`, or `setpriv` are unavailable on a host, Understudy refuses to run unisolated code and reports the sandbox as unavailable.

## How it uses Fly.io Sprites

| Sprite feature | How Understudy uses it |
| --- | --- |
| Persistent disk | The desk, checkpoints, rehearsals, and event log live on the Sprite's persistent disk and survive restarts and sleeps. |
| Sleep / wake | The Sprite sleeps when idle and wakes on the next request with its files intact. |
| Checkpoints | Every Understudy checkpoint calls `sprite-env checkpoints create` for a real Sprite disk checkpoint and displays its version ID (e.g. `Sprite v112`). Understudy also keeps its own copy of the desk for instant diffs and fast in-app Restore. |
| Understudy copies | Directory copies on the same Sprite, combined with Linux namespace sandboxing for code execution. See the note below on Sprite forks. |
| Connectors | Live NVIDIA model calls (Custom API connector) and read-only GitHub calls go through `http://sprite.internal/v1/gateway/...`. No API key is stored on the Sprite. |

**Honest notes on limitations:**
- **Forks:** Real Fly.io Sprite forks (`fly sprites fork`) are created from the control plane outside the Sprite, not from inside a Sprite without giving the Sprite a Fly API token. To keep credentials off the Sprite, Understudy creates each understudy as a directory copy on the same Sprite and isolates code execution with Linux namespaces (`unshare` + `chroot` + `setpriv` + `--net`).
- **Restore:** Clicking **Restore** in the web UI puts back Understudy's own saved copy of the desk directory without restarting the whole Sprite VM. The real Sprite disk checkpoint (`Sprite v...`) taken alongside it can be restored separately with `fly sprites checkpoint restore`.
- **External writes:** A sandbox protects files, not outside services. If a request plans an external write (e.g. opening a GitHub issue), it is held during rehearsal and only becomes confirmable after promotion; in this build, confirming records the approval without performing an external write.

## Connectors

- **NVIDIA model (Custom API connector):** Plans free-form file and code edits through the Sprites gateway. Every planned path is validated to stay inside the desk, and code edits are automatically tested in the Linux namespace sandbox.
- **GitHub connector (read-only):** Reads the connected account and recently updated repositories during rehearsals, and powers **Import from GitHub**. Non-GET GitHub calls are refused.

The **Backstage** panel displays live **Credential isolation** (scanning the desk, understudies, checkpoints, state, and logs for key-like values), **Execution sandbox** status, **Connector calls**, and the **Event log**.

## Run locally

Requires Node.js 20 or newer (developed on Node.js 24, deployed on Node.js 26). Zero npm dependencies and no build step.

```bash
npm start            # http://localhost:8787
npm test             # node --test (includes live Linux namespace isolation tests)
```

## Built-in demo scenario

The seeded desk includes a small personal project in `project/` (`expenses.mjs`, `expenses.test.mjs`, `trip.csv`) alongside notes, drafts, and lists:

1. Ask the agent to *"Add a 10% service fee to splitSummary in project/expenses.mjs"* (or click **Rehearse a broken code edit**).
2. Understudy saves a checkpoint, edits only the understudy copy, and runs `node --test` in the isolated Linux namespace sandbox.
3. Existing tests fail → **Promotion is blocked** and the real desk is untouched.
4. Click **Ask AI to fix** (or **Add optional fee & pass tests**) → the model makes `serviceFeePct` optional (default `0`), all tests pass in the sandbox, and **Promote to real desk** unlocks.
5. Promote applies the verified change after another checkpoint, with one-click Restore anytime.

## Deploy on a Sprite

1. Create a Sprite and copy this folder to `/home/sprite/understudy`.
2. In the Sprites dashboard, create a model connector (e.g. Custom API for NVIDIA) and/or a GitHub connector, and grant this Sprite access.
3. Register the service on the Sprite:

```bash
cd /home/sprite/understudy
sprite-env services create http --http-port 8080 --cmd node --args server.mjs \
  --dir /home/sprite/understudy \
  --env PORT=8080 \
  --env UNDERSTUDY_RUNTIME=sprite \
  --env UNDERSTUDY_GATEWAY=sprites \
  --env SPRITES_GATEWAY_BASE=http://sprite.internal/v1/gateway \
  --env GITHUB_CONNECTION_ID=<github-connection-id> \
  --env MODEL_CONNECTION_ID=<model-connection-id> \
  --env MODEL_PROVIDER=custom_api \
  --env MODEL_NAME=<model-name>
```

No API key is placed on the Sprite. The keys stay in the connectors.

## Project layout

```
server.mjs        HTTP server, API routes, rehearsals, promotion gate, GitHub import
lib/sandbox.mjs   Linux namespace + chroot + setpriv isolated test runner
lib/agent.mjs     rehearsal flow, planning, sandbox verification
lib/planner.mjs   built-in planner for plain free-form requests
lib/runtime.mjs   desk, checkpoints, Sprite checkpoint IDs, restore, understudy copies
lib/gateway.mjs   mock gateway and Sprites gateway client
lib/seed.mjs      sample desk files including project/ expense splitter
public/           web UI
test/             node --test suites (20 tests incl. sandbox escape/isolation probes)
```
