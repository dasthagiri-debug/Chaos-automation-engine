# Simulive load test: 200 attendees (DevOps runbook)

QA needs **200 simulated attendees** in one **production** Simulive webinar so we can see how the room holds up. This run checks two problems real attendees reported:

1. **Drops:** in earlier sessions, around 70–80 of 150 real attendees were dropped from the room.
2. **Repeated poll/offer notifications (new, 15 Dec):** some attendees got "New poll has been published" / "Offer has been deactivated" notifications again and again, although only one poll and one offer were published. Each attendee now records every poll/offer notification and every jump in its video time, and flags any repeat. Nothing about how to run it changes for you.

Every attendee is a headless Chrome that registers through the real registration page, waits for the session and enters the room. About half of them only watch. The other half chat, reply, react, ask questions, vote in polls and click the offer, at human pace.

**We need from you:** compute (8 workers), a start at the agreed time, and server-side monitoring during the run.

---

## 1. Compute

| | Value |
|---|---|
| Workers | **8** (ECS Fargate tasks or VMs) |
| Attendees per worker | **25**, 200 in total |
| Size per worker | **4 vCPU / 16 GB RAM** (each headless Chrome uses about 300–500 MB while playing video) |
| Shared memory | `--shm-size=2g` on Docker. On Fargate the script passes `--disable-dev-shm-usage`, so no change is needed |
| Network | Public egress to `*.easywebinar.live`, `*.easywebinar.ai`, `*.ewebinar.live`, and the offer's link domain |
| Duration | Session length plus up to 15 min of waiting, about **75 min** for a 60-min webinar |

If you can, spread the workers over 2–3 regions or IPs, so 200 attendees don't all come from one address.

> If a worker goes above ~85% RAM or CPU, please tell QA. Drops at that point are caused by the worker, not the product.

---

## 2. Build the image

```bash
cd simulive
docker build -t ew-simulive-load .
```

The base image `mcr.microsoft.com/playwright:v1.60.0-noble` must match `@playwright/test` **1.60.0** in `package.json`. If you change one, change the other.
Note: QA has run the script itself on prod, but this Docker image has **not** been built yet (there is no Docker on QA's machine). Please do one test build and the 1-attendee smoke test in section 5 first.

---

## 3. Settings (environment variables)

QA gives you the values in **bold** before each run.

| Variable | Required | Example | Meaning |
|---|---|---|---|
| **`BASE_URL`** (or `REG_URL`) | yes | `https://supportteam1.easywebinar.live/event-registration-1443` | The webinar's registration page |
| **`CONTAINER_ID`** (or `WORKER_ID`) | yes | `1` … `8` | **Must be different on every worker.** Each worker gets its own range of attendees |
| `BOT_COUNT` | yes on ECS | `25` | Attendees on this worker |
| **`RUN_TAG`** | yes | `1912a` | **The same on every worker.** Makes attendee emails unique for this run |
| **`OFFER_URL`** | no | `google.com` | Part of the offer's link, used to check that the offer redirect works. Leave empty to skip the check |
| `DURATION_MIN` | no (default 60) | `75` | Safety cap: session length + ~15 min. Attendees leave by themselves at session end: when their video stops for 60 s (`STALL_MS`) they reload once and land on the room's thank-you page (`session_ended` in the log) |
| `ENTRY_TIMEOUT_MIN` | no (default 30) | `30` | How long an attendee waits for the session to start |
| `RAMP_MS` | no (default 4000) | `4000` | Gap between joins on one worker. All 200 are in within about 2 min |
| `ACTIVE_RATIO` | no (default 0.5) | `0.5` | Share of attendees who interact. QA decides this |
| `REPEAT_LIMIT` | no (default 2) | `2` | Notifications per poll/offer before it is flagged as a repeat (1 + one rejoin). Leave as is |
| `RAW_FRAMES` | no (default 15) | `15` | Debug sample of socket messages per attendee. Leave as is |

Do **not** change `FAST` or `FORCE_PERSONA`. They are for QA's short test runs only.

Attendee emails look like `dasthagiri+sim<RUN_TAG><nnn>@easywebinar.com`, which is a QA-owned mailbox.

---

## 4. How to run

**Start all 8 workers 10–15 minutes before the session starts**, within the same minute. Attendees register, wait on the thank-you page and enter the room when the session starts.

### Option A: GitHub Action `ECS Simulive Swarm Deploy` (recommended)
This folder lives next to the live-room chaos bot in this repository and uses the same cluster, subnets, security group, OIDC role and ECR repository. It is kept apart so the two never interfere:

| | Live room (chaos) | Simulive (this folder) |
|---|---|---|
| Code | `Pages/`, `tests/` | `simulive/` |
| Workflow | `ecs-chaos-deploy.yml` | `ecs-simulive-deploy.yml` |
| Image tag | `:latest` | `:simulive-latest` |
| Task definition | `ECS_TASK_FAMILY` | `ECS_TASK_FAMILY_SIMULIVE` |

**One-time setup (DevOps):**
1. Create a task definition for Simulive: copy the chaos one, keep the container name `ew-playwright-chaos`, set the image to `<ECR repo>:simulive-latest` and the size to **4 vCPU / 16 GB**. Do not set a `command` (the image's CMD starts the run).
2. Add its family name as the repository secret **`ECS_TASK_FAMILY_SIMULIVE`**.

**Each run:** Actions → *ECS Simulive Swarm Deploy* → Run workflow, with `base_url`, `run_tag` and `offer_url` from QA (defaults: 8 tasks × 25 attendees, `duration_min` 75). Start it 10–15 minutes before the session. Tasks are launched 15 s apart.

Run the 1-attendee smoke test (section 5) first by running the workflow with `total_tasks=1`, `bot_count=1`.

### Option B: plain VMs with Docker
Run this on each VM, changing only `CONTAINER_ID`:
```bash
docker run --rm --shm-size=2g \
  -v $PWD/results:/app/scripts/load-simulive/results \
  -e BASE_URL="<from QA>" -e OFFER_URL="<from QA>" -e RUN_TAG="<from QA>" \
  -e CONTAINER_ID=1 -e BOT_COUNT=25 -e DURATION_MIN=75 \
  ew-simulive-load
```

### To stop early
Stop the tasks or containers. Nothing needs cleaning up on the infrastructure side.

---

## 5. Smoke test first (≈5 min, 1 attendee)
Before the real run, start **one** container with `CONTAINER_ID=99 BOT_COUNT=1`, using a webinar and session that QA gives you. In the log you should see:
```
Worker 99: attendees 99-99 (1) -> https://...
[w99] #99 registered
[w99] #99 joined
```
If you see `error ... locator.waitFor: Timeout`, the image or network isn't working. Please send QA that log line.

---

## 6. What the logs show
Every event prints one line to stdout, which ends up in CloudWatch: `[w<worker>] #<attendee> <event> <detail>`.

| Event | Meaning |
|---|---|
| `registered` → `joined` | Attendee is in the room |
| `poll_seen` / `poll_voted` | A poll appeared, and the attendee voted |
| `offer_seen` / `offer_clicked` | The offer appeared, and the attendee clicked it and the redirect was correct |
| `chat_sent`, `chat_replied`, `chat_reacted`, `chat_deleted`, `question_asked`, `question_deleted` | Interaction |
| **`dropped <reason>`** | **The attendee was thrown out of the room.** `duplicate-tab` means the same attendee link opened elsewhere; `gone` means the player disappeared |
| `rejoined` / `gave_up` | Re-entry after a drop worked / failed |
| `session_ended` / `finished` | Normal end |
| `video_stalled` | The video stopped moving for 60 s; the attendee reloads once (normal at session end, a problem if it happens mid-session) |
| **`dup_notification` / `toggle_flap`** | **The bug we are hunting:** this attendee got the same poll/offer notification more than twice, or "published" again after "deactivated". A screenshot is saved |
| `poll_reappeared` / `offer_reappeared` | A poll/offer vanished from the tab and came back |
| `video_jump` | The attendee's video time jumped back >2 s or forward >10 s (file only, not printed). Repeats are likely tied to this |
| `action_failed <step>` | One interaction failed. The attendee stays in the room |
| `error` | The attendee could not register or join |

CloudWatch Insights query for the overall picture:
```
fields @message
| parse @message /\] #\d+ (?<event>\w+)/
| stats count(*) by event
```

---

## 7. Please watch these during the run, with UTC times
- Worker CPU and RAM.
- Prod **socket/realtime servers and Redis**: connection count, errors, memory, evictions.
- Load balancer / WAF / CDN: any **429, 403 or 5xx**, or blocks on the worker IPs.
- The time of any spike. QA will compare it with the `dropped` times.

---

## 8. After the run
Send QA the **results folder from every worker** (`/app/scripts/load-simulive/results/worker-<id>/`: `events.jsonl` plus screenshots of drops, errors and repeats), or the CloudWatch log export. QA merges them with:
```bash
node scripts/load-simulive/summarize.js <folder containing worker-1 … worker-8>
```
The report shows joins, drops per minute, interactions, errors, and a **Repeated poll/offer notifications** section (how many attendees got repeats, the worst ones, and whether they are the ones with reconnects or video jumps). Drops clustered in the same minute point to the server; drops spread over time point to the client or worker.

---

## 9. Safety notes (production)
- Use only the webinar QA names; it belongs to QA's own account.
- QA switches off registration and reminder emails on that webinar before the run.
- Don't raise attendee counts or rerun in a loop without QA. This is a one-off, agreed test on prod, not an open-ended load test.
- No credentials are needed. Attendees register like members of the public, and the image contains no secrets.
