# Deploying Patron

**`git push` deploys nothing.** Not the daemon, and not the web app either —
it is easy to half-remember this as "Railway is manual, Vercel is automatic"
and ship three web commits that never left the laptop. Neither service is connected to the repository.
Verified against each provider's own API, not assumed:

| Service | Where it runs | Source |
|---|---|---|
| `daemon/` | Railway — `patron-daemon-production-9e41.up.railway.app` | **No repo connected.** CLI uploads only. |
| `web/` | Vercel — `patron-guild.vercel.app` | CLI uploads only; every deployment in the list is CLI-triggered. |
| `services/portfolio-check/` | Railway — `patron-portfolio-check-production.up.railway.app` | **No repo connected.** CLI uploads only. |

This cost most of an afternoon once. Two fixes were correct on the first
attempt and looked broken for hours because production was still running old
code, and the same bugs were diagnosed three times against a daemon that had
never received them. Pushing and waiting is not deploying.

## Deploy the daemon

```sh
cd daemon
railway up --detach --service 3d4938d8-cb3f-4573-a72a-2f94c9ee9fa8
```

The service flag is required — the project has more than one service, and
without it the CLI refuses rather than guessing.

The id above was wrong in this file for a while (`19932c82…`, alongside the
old hostname) and `railway up` answered `Service not found` — which reads
like a permissions or login problem rather than a stale note. `railway status`
in `daemon/` prints the live service id, url and volume; trust it over this
file, and correct this file when they disagree.

## Deploy the web app

```sh
cd "$(git rev-parse --show-toplevel)"
vercel deploy --prod --yes
```

**From the repository root, not from `web/`.** The Vercel project's Root
Directory is already set to `web`, so deploying from inside `web/` makes it
look for `web/web` and fail with "The provided path … does not exist".
Deploying from the root with no link fails differently — it tries to create a
new project named after the folder and is rejected for the capital letter. The
link lives in `web/.vercel/project.json`; copy it to `.vercel/project.json` at
the root once and both problems go away.

`--prod` moves the `patron-guild.vercel.app` alias. Confirm with
`vercel inspect <deployment-url>` and check the Aliases block.

## Deploy the portfolio-check service

```sh
cd services/portfolio-check
railway up --detach
```

## Confirm the deploy actually landed

Do not trust that it shipped. Ask the daemon which build is answering:

```sh
curl -s https://patron-daemon-production-9e41.up.railway.app/healthz
```

```json
{
  "ok": true,
  "commit": "unknown",
  "startedAt": 1786205610796,
  "uptimeSeconds": 25,
  "disputeBackfill": { "status": "done", "found": 1, "wrote": ["56"] }
}
```

`uptimeSeconds` resetting is the proof a new build is live. `disputeBackfill`
reports what the boot-time repair did, so "the deploy never landed" and "the
repair ran and found nothing" stop being indistinguishable — which is exactly
how a silent failure survived three rounds of fixes.

`commit` reads `unknown` under CLI deploys: Railway only injects
`RAILWAY_GIT_COMMIT_SHA` for git-triggered builds. Since nothing here is
git-triggered, treat `uptimeSeconds` as the signal.

For the web app, compare the served bundle hash with the local build:

```sh
curl -s -A "Mozilla/5.0" https://patron-guild.vercel.app/ | grep -o 'index-[A-Za-z0-9_-]*\.css'
ls web/dist/assets/ | grep css
```

They must match. Note that repeated automated requests trip a Vercel bot
checkpoint that returns 403 to scripted clients while the site stays fine for
real browsers — if a probe suddenly sees no page at all, check for
`Vercel Security Checkpoint` before concluding the deploy broke. The raw
deployment URL (`web-<hash>-<org>.vercel.app`) is not behind that checkpoint and
is the reliable target for automated verification.
