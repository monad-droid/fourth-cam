# FourthCam

Records the Tesla in-car browser's cabin camera and mic in 3-second chunks, buffers them in IndexedDB, and uploads each chunk to your server. The car keeps a chunk until the server confirms it with a 200 and a matching SHA-256.

```
server/
  server.js          Express app: pages + API
  lib/store.js       data paths, device tokens, pairing codes (shared)
  admin.js           CLI: one-time pairing codes, device list
  export.js          CLI: verify hashes, concatenate a session, export MP4, gap report
  public/r.html      recorder: live dark map on screen, recording underneath
  public/vendor/     MapLibre GL 6.20.0 (BSD-3, served from this server)
  public/test.html   diagnostics
  public/pair.html   pairing
  public/index.html  blank page at /
deploy/
  Caddyfile          HTTPS + 4thcam.com -> fourthcam.com 301
  fourthcam.service  systemd unit
  install.sh         server install (run as root)
CHECKLIST.md         in-car test plan
```

## 1. DNS records (add at your registrar)

First delete any existing parking, "URL forwarding" or ALIAS records on `@` and `www` for both domains. They conflict with these records and will break certificate issuance.

| Domain | Type | Host/Name | Value | TTL |
|---|---|---|---|---|
| fourthcam.com | A | `@` | `178.156.243.35` | 300 |
| fourthcam.com | A | `www` | `178.156.243.35` | 300 |
| 4thcam.com | A | `@` | `178.156.243.35` | 300 |
| 4thcam.com | A | `www` | `178.156.243.35` | 300 |

Add `AAAA` records only if you know the server's IPv6 address and Caddy is reachable on it. A wrong AAAA record makes Let's Encrypt validation fail. Once everything works you can raise the TTL to 3600.

Check propagation before starting Caddy:

```bash
dig +short fourthcam.com 4thcam.com www.fourthcam.com www.4thcam.com
```

All four should print `178.156.243.35`.

## 2. Deploy (Debian/Ubuntu server, with Node.js 20+ and Caddy installed)

Ports 80 and 443 must be open to the internet (Let's Encrypt HTTP/TLS challenge).

From your computer, in this repo:

```bash
rsync -a --exclude node_modules --exclude .git ./ root@178.156.243.35:/opt/fourthcam/
```

On the server:

```bash
apt-get install -y ffmpeg
```

```bash
/opt/fourthcam/deploy/install.sh
```

```bash
cat /opt/fourthcam/deploy/Caddyfile >> /etc/caddy/Caddyfile
```

```bash
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
```

```bash
systemctl reload caddy
```

```bash
curl -sI https://fourthcam.com/r | head -1
```

```bash
curl -sI https://4thcam.com/x | grep -i -E '^HTTP|^location'
```

Expected: `HTTP/2 200`, then `HTTP/2 301` with `location: https://fourthcam.com/x`.

If your Caddyfile already has a global options block or other sites, appending is fine. If it already defines any of these four hostnames, merge by hand instead.

`install.sh` creates a `fourthcam` system user, `/data` (mode 700), `/etc/fourthcam.env` with a random `ADMIN_TOKEN`, and starts the systemd service on 127.0.0.1:8787. Updating later means: rsync again, then `systemctl restart fourthcam`.

## 3. Operating it

### Accounts and the viewer (`fourthcam.com/v`)

Each person gets an account with a 100-bit login key (`XXXXX-XXXXX-XXXXX-XXXXX`). They sign in at `/v` on a phone or computer (30-day cookie), see only their own recordings, and can **Prepare video → Play / Download**, view the **Integrity record** (receive times + SHA-256 per piece), and **Delete**.

```bash
sudo -u fourthcam node /opt/fourthcam/server/admin.js account-create "Name"
```

Prints a one-time **setup link** (`/v?setup=…`, default 72 h). Send it to the person: opening it shows *them* their login key once and signs them in. The key is generated on the server, shown only to them, and stored only as a hash, so you never see it. They can change it any time with **Change key** in the viewer. Then make that person's car pairing code:

```bash
sudo -u fourthcam node /opt/fourthcam/server/admin.js pair-code 1440 --account <accountId>
```

Other commands: `accounts` (shows whether each person has set their key), `devices`, `assign-device <deviceId> <accountId>` (move an already-paired car/profile into an account), `setup-link <accountId>` (re-issue an unused/expired link), `reset-key <accountId>` (lost or exposed key: old key stops at once, all logins signed out, prints a new setup link), `trash`, `restore <sessionId>`.

What this does and doesn't protect: you can't see or recover anyone's key. As the server operator you can still reset an account (which they would notice, since their key stops working) and you can read the stored recordings directly on disk. Making recordings unreadable to the operator would need encryption inside the car with a key only the owner holds; that is not built.

Security: keys are stored only as SHA-256 hashes; login is limited to 10 attempts / 15 min per IP plus a global brake after 300 failures/hour; cookies are `HttpOnly; SameSite=Strict; Secure`; state-changing requests from other origins are refused; anything not owned by the signed-in account answers 404.

**Delete** needs no key within 15 minutes of signing in (or of last typing the key); after that it asks for the login key again, so a phone left signed in for days can view but not erase. It is refused while a recording is still uploading (piece received < 2 min ago), and moves the recording to `/data/_trash`, where it is erased after `TRASH_DAYS` (default 7; set in `/etc/fourthcam.env`, `0` = erase immediately). Until then `admin.js restore <sessionId>` brings it back. Exports (MP4s) live in `/data/_exports` and are rebuilt on demand.

Pairing code (valid 15 min, single use):

```bash
sudo -u fourthcam node /opt/fourthcam/server/admin.js pair-code
```

List sessions (run on the server, or anywhere with the token):

```bash
curl -s -H "Authorization: Bearer $(sudo grep ADMIN_TOKEN /etc/fourthcam.env | cut -d= -f2)" https://fourthcam.com/api/sessions
```

Export a session to MP4 on the server:

```bash
sudo -u fourthcam node /opt/fourthcam/server/export.js <sessionId> /tmp/export
```

Or copy it to your computer and export there (needs Node 20+ and ffmpeg; run `npm ci` in `server/` once):

```bash
rsync -a root@178.156.243.35:/data/<sessionId> ./data/
```

```bash
DATA_DIR=./data node server/export.js <sessionId>
```

`export.js` checks every chunk's SHA-256 against `manifest.json`, lists missing sequence numbers, writes the byte-exact concatenation of each recorder segment (`segment-N.webm`), transcodes to H.264/AAC, joins the segments into `<sessionId>.mp4`, and prints the wall-clock gap between segments.

Revoke a device: edit `/data/_auth/devices.json` and add `"revoked": true` to that entry. It takes effect on the next request, with no restart. There's no CLI for this because it wasn't in the spec.

### Data layout

```
/data/<sessionId>/<seq>.webm      chunks, opened O_EXCL (never overwritten), fsync'd, mode 0440
/data/<sessionId>/manifest.json   per chunk: seq, segment, bytes, sha256, server receivedAt, client time, mime
/data/<sessionId>/events.jsonl    lifecycle events + server receivedAt (may contain duplicates; "id" is unique)
/data/_reports/*.json             /test reports
/data/_auth/                      hashed device tokens and pairing codes
```

`<seq>` is a session-wide counter. A track ending and restarting starts a new *segment* (a new WebM header) but keeps counting `seq`. If the browser only supports MP4, chunks are saved as `.mp4`; Chromium supports VP9 WebM, so expect `.webm`.

## 4. API

| Method | Path | Auth | Notes |
|---|---|---|---|
| POST | `/api/pair` | none (10 attempts / 15 min / IP) | `{code}` → `{token}` |
| POST | `/api/chunk/:sessionId/:seq` | `X-Device-Token` | raw body. Headers `X-Segment`, `X-Mime`, `X-Client-Time`, `X-SHA256`. Same bytes again → 200 `dup`. Different bytes → 409. Hash mismatch → 400 |
| POST | `/api/events/:sessionId` | `X-Device-Token` | `{events:[...]}` appended to `events.jsonl` |
| POST | `/api/report` | `X-Device-Token` | JSON stored in `/data/_reports` |
| GET | `/api/sessions` | `Authorization: Bearer <ADMIN_TOKEN>` | summary + missing seqs |
| POST | `/api/v/login`, `/api/v/logout` | login key / cookie | viewer sign-in |
| POST | `/api/v/setup` | one-time setup code | creates the person's key, returns it once, signs in |
| POST | `/api/v/change-key` | cookie (+ key unless signed in < 15 min) | new key; other logins signed out |
| GET | `/api/v/sessions` | cookie | the account's recordings |
| POST/GET | `/api/v/sessions/:id/export` | cookie | start / poll MP4 preparation (one at a time, low CPU priority) |
| GET | `/api/v/sessions/:id/file[?dl=1]` | cookie | the MP4 (Range supported) |
| GET | `/api/v/sessions/:id/manifest` | cookie | integrity record |
| POST | `/api/v/sessions/:id/delete` | cookie + login key | move to trash |

A session belongs to the device that created it, so other devices get 403. 30 failed auth attempts per IP in 15 minutes block that IP with 429 for the rest of the window. There's a general cap of 1500 API requests per minute per IP, set high so a backlog can flush quickly. Logging covers errors, auth failures, pairing and rate-limit hits only. Caddy access logs are off.

## 5. Behaviour and known limits

**Screen:** /r shows a dark live map (MapLibre + OpenFreeMap data) centred on the car's location, with a tiny status dot top-right. The map is display only and runs separately from the recorder: if it fails (no signal, no WebGL, location denied) recording is unaffected. Location is requested after the camera/mic prompt is answered (one extra Allow). The last position is kept only in the car's browser (rounded to ~10 m) so the map opens in the right place; coordinates are not sent to the server. OpenFreeMap, a free third-party service, receives map-tile requests and so sees the approximate area being viewed.

What was tested here (headless Chromium with a fake camera and mic): pairing; unpaired /r showing an inert notes screen; recording; going offline and queuing in IndexedDB; closing the page while offline, then reopening /r, which uploads the leftovers first; a track ending followed by an automatic new segment in the same session; a short press not stopping but a 2 s hold stopping, followed by "Saved"; /test report; export with hash check; write-once/409/dup/hash-mismatch; rate limits. **None of it has run on a Tesla.** The in-car checklist is the real test.

Honest limits:

- **Up to ~3 s can be lost on a hard kill.** The chunk being recorded when the browser process dies is never emitted. On `visibilitychange→hidden`, `pagehide` and `freeze`, the page calls `requestData()` to flush early, but that only helps if the page lives long enough to write it to IndexedDB.
- **Leftovers upload only when /r is opened again.** Nothing runs in the background without the page (no service worker; not in spec).
- **/r needs a connection to load.** If the car has no signal when you open the bookmark, the page won't load at all. A service worker could fix this, but it wasn't specified.
- **Auto-restart may show Tesla's Allow prompt again.** If the track ends, the page retries `getUserMedia` when the page becomes visible, on `devicechange`, and with backoff (3 → 30 s). If Tesla prompts on every request, you may see the prompt again after leaving Park. Whether it does is one of the things the event log will tell you.
- **Upload bandwidth.** Bitrate is Chromium's default for the resolution the camera gives. If the car's uplink is slower than the bitrate, chunks pile up in IndexedDB. They're kept, not lost, but they reach the server late, and that's exactly the footage that's at risk if the car is taken. Check `manifest.json` receive times against client times after test (c).
- **Requested 1920×1080 ideal.** Chrome defaults to 640×480 if you ask for nothing. Whatever Tesla actually provides shows up in /test and in the `segment-start` event.
- **Audio:** echo cancellation and noise suppression are off (they can suppress a voice at the window); auto gain is on.
- **Users can delete their own recordings** (key re-entry unless signed in within 15 min, 7-day trash). Chunks are still never overwritten.
- **"Write-once" is enforced by the app, not the filesystem.** Root on the server can still delete files. The manifest hashes prove consistency, not provenance. For stronger guarantees, copy sessions off-box (e.g. a nightly rsync to storage you control).
- **The token lives in localStorage.** A Tesla software update or a browser data clear could wipe it, and then /r just shows the blank notes screen. Re-pair if that happens. Opening /test is a quick way to check: a blank page means it's unpaired.
- **"Token-protected" /test:** the page is served to anyone but does nothing without a token, and `/api/report` rejects requests without one. The HTML contains no secrets.
- Recording laws vary by state (some require all-party consent for audio). That's worth checking for where you drive. This is not legal advice.
