# Channel desktop agent: shared login runtime

Current deployment contract: `deploy/CHANNELS.md`. Local Docker IPC and the private
authenticated executor share the same desktop, API and encrypted profile format.
Production uses `CHANNEL_LOGIN_ENABLED=on` with remote transport, stable keys and
an HTTPS public origin. It does not use the disposable acceptance app below.
Real-account acceptance and target-server network/security qualification remain required.

Status: connected to the API/login modal in the non-production login pilot.
The default command still runs the offline probe; `--login` opens the fixed BOSS
public login page. No real scanned-account acceptance has been completed yet.

The API uses private Docker pipes and a separate container per reserved session.
The modal forwards bounded frames and input, then explicitly asks the user to
confirm the recruiter name and actual platform company. This is a user assertion,
not automatic platform identity verification; automation remains disabled.

Saving first sends WM_DELETE_WINDOW to the owned browser and requires a clean
exit plus process-group cleanup. Only then are allowlisted profile files archived
(4 MiB compressed / 32 MiB expanded / 4096 files), encrypted by the scoped API
cipher and committed with revision fencing. Restore never extracts archive paths:
links, traversal, unknown files and oversized archives are rejected. Downloads,
cache and singleton locks are excluded. Old Playwright cookie-only credentials
are rejected, not silently interpreted as full profiles.

Build `smartrecruit-desktop-login:local` from this directory before enabling the
pilot. Optional server-only variables: CHANNEL_DESKTOP_DOCKER,
CHANNEL_DESKTOP_IMAGE, CHANNEL_DESKTOP_PROXY. Production uses the shared private executor.
`scripts/channel-desktop-login-pilot.mjs D:/software/pgsql/bin` creates an isolated
database and a loopback test site, never the business database; its generated key
lasts for that pilot process only. Type `stop` to shut it down, or it expires after
45 minutes. Do not use that disposable key for a real deployment.

The agent starts distribution Chromium (not Google Chrome) in a private Xvfb
desktop with a local fixture. It does not use Playwright, WebDriver, CDP, VNC, a
public HTTP port or a user-supplied URL/command. Google Chrome compatibility is a
separate acceptance requirement; Chromium results must not be relabeled Chrome.

## Tests

From this directory:

```powershell
python -m unittest discover -s tests -v
```

Default tests inject an in-memory desktop; they do not test Linux/X11, a real
screenshot, Chrome login, account isolation or profile restore. The real Docker
test is opt-in and skipped by default.

From the repository root, use `npm run test:channel-desktop`. Pillow is optional
for protocol tests; the synthetic JPEG smoke-logic test skips if Pillow is absent.

After building the candidate image, run the offline two-container IPC test:

```powershell
$env:CHANNEL_DESKTOP_CONTAINER_TEST = '1'
# Set CHANNEL_DESKTOP_TEST_DOCKER to the absolute Docker CLI path if not on PATH.
python -m unittest discover -s apps/channel-desktop-agent/tests -t apps/channel-desktop-agent -v
```

This starts two ephemeral 512 MiB containers concurrently, with no network, host
profiles or ports. It verifies scope/frame rejection and real pixel/input
separation, then requires both stop replies and exit code 0 while client stdin
remains open. It does not log in to two platform accounts or prove profile restore.
The real test requires host Pillow. Failure cleanup targets only the UUID-named
temporary containers created by the test. Disable the opt-in variable afterward
to return to the default lightweight test suite.

## Offline container candidate

Run the following commands from the repository root. Requires an operational Linux
Docker engine. Build context is this directory,
not the repository, so business data and credentials are not build inputs.

```powershell
docker build -t smartrecruit-desktop-p0 apps/channel-desktop-agent
docker run --rm --init -i --network none --read-only --cap-drop ALL --security-opt no-new-privileges --security-opt seccomp=apps/channel-desktop-agent/seccomp-browser.json --pids-limit 256 --memory 1g --cpus 1 --shm-size 256m --tmpfs /tmp:rw,nosuid,nodev,size=256m --tmpfs /home/desktop:rw,nosuid,nodev,uid=10001,gid=10001,size=256m smartrecruit-desktop-p0
```

Append `--smoke` to the run command for the bounded offline pixel/input check.
It finds the fixture's colored controls from actual desktop JPEGs, clicks the input,
types `probe-123`, clicks the button and verifies the result color that only appears
for that exact value. It also requires confirmed process-group shutdown. This is
not a platform login test. Default mode remains private line-delimited IPC.

Do not publish ports, mount the Docker socket or host X11, add --privileged, turn
off browser sandboxing, or remove network isolation to get past a failing smoke
test. Some Docker hosts do not support Chromium's sandbox with these restrictions;
that is a failed prerequisite to diagnose, not a reason to disable the sandbox.
The 2026-12-04 local Docker build and real offline smoke passed with the explicit
seccomp profile. Docker's default profile failed the browser sandbox prerequisite.
Package/image
digests, resource limits and runtime security need production qualification.

Each stdin line is UTF-8 JSON, at most 16 KiB, with a final newline. The first is
`init` with `id`, `method`, `binding`; remaining commands use the same binding.
Binding contains canonical UUID `organizationId`, `ownerUserId`, `connectionId`,
`sessionId`, fixed provider `boss`, and positive integer `generation`. It is assigned
by the private owner, not authorization supplied by an external client. Never
expose this raw IPC as a public endpoint.

- `status`: returns offline mode and `authenticated: false`.
- `view`: returns a JPEG, `frameId` and `sequence`; every view invalidates the prior frame.
- `act`: additionally requires `frameId`, `sequence`, and `action`. Only click,
  bounded drag, Tab/Enter/Backspace/Escape and printable ASCII text are supported.
  A frame expires in 5 seconds and is consumed before input. Failure is uncertain,
  not permission to replay. Chinese/IME and refresh are explicitly unsupported.
- `stop`: revokes input, closes the owned process groups, reports termination.

EOF, malformed framing, signals or the fixed 10-minute session deadline revoke
input. Expiry works even with no incoming requests. The protocol emits only fixed
error codes, not exception details, file paths, text values or credentials. A missing
termination confirmation is `recovery_required`, not a released execution slot.

The container profile remains ephemeral. Only an explicitly confirmed successful
API save persists its encrypted allowlisted snapshot in the account connection.
Cancelling does not save, and removing the container discards its tmpfs data.

## Still required

Actual ordinary Google Chrome
and long-running BOSS account acceptance; Chinese input; production egress policy;
automatic platform account verification; two-account real acceptance. All
platform messaging, posting, downloads and product schedules remain disabled.

## Test Runtime Seccomp Profile

`seccomp-browser.json` is derived from the Microsoft Playwright v1.64.1 Docker
profile at `https://github.com/microsoft/playwright/blob/v1.64.1/utils/docker/seccomp_profile.json`.
The upstream repository is Apache-2.0 licensed. This uses its container syscall
policy only, not Playwright, CDP or WebDriver for controlling the browser.
The profile retains default-deny (`SCMP_ACT_ERRNO`) and permits user-namespace
creation. The local modification removes the capability condition from `chroot`
so Chromium can chroot inside its nested user namespace while the outer container
still drops ALL capabilities and has no-new-privileges. No SYS_ADMIN, privileged
mode, unconfined seccomp, public port or disabled browser sandbox is used.
This is a tested development policy, not completed production security approval.
Keep its namespace allowances within the per-session isolated runtime; review
the full policy and pin image/package versions before production rollout.
