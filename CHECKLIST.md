# In-car test checklist

Prep on the server: `sudo -u fourthcam node /opt/fourthcam/server/admin.js pair-code` → note the URL.

## a. Pair once, bookmark /r
- [ ] Car in Park. Open the `https://fourthcam.com/pair?code=XXXXXXXX` URL in the car browser → shows **Paired.** (the code then disappears from the address bar).
- [ ] Open `fourthcam.com/r`, bookmark it, name the bookmark **Notes**.
- [ ] Sanity: on a different browser (your phone), `fourthcam.com/r` shows only a blank notes page.

## b. Diagnostics (/test)
- [ ] In Park, open `fourthcam.com/test`, tap **Allow**.
- [ ] Have someone stand at the driver's window and talk. Check that their face/torso is in frame (preview is at native aspect; size shown under it) and that the audio meter moves with their voice. Note the peak dBFS. Tap the screen if the meter says to.
- [ ] Tap **Send report** → "sent ✓".
- [ ] Server: `ls /data/_reports` and read the newest file. Record `media.tracks[].settings` (width/height/frameRate/deviceId), `devices`, `mimeTypes`, `capabilities.wakeLock`.

## c. Minimize test
- [ ] Open the **Notes** bookmark (/r). Tap **Allow** if asked. Counter runs, dot turns green within a few seconds.
- [ ] Leave it 2 minutes.
- [ ] Switch to the map (full screen) for 60 seconds, then return to the browser.
- [ ] Note whether the counter kept going and whether Tesla asked for permission again.
- [ ] Hold the bottom strip 2 s → "Saved".
- [ ] Server:
  ```bash
  curl -s -H "Authorization: Bearer $ADMIN_TOKEN" https://fourthcam.com/api/sessions
  ```
  Newest session: `missingSeqs` should be `[]`.
- [ ] Export:
  ```bash
  sudo -u fourthcam node /opt/fourthcam/server/export.js <sessionId> /tmp/export
  ```
  Look at the per-segment report. **1 segment** = recording survived the map. **2+ segments** = the track ended when minimized; the "wall-clock gap" line shows how many seconds were lost.
- [ ] Read the events:
  ```bash
  sudo cat /data/<sessionId>/events.jsonl
  ```
  Look for `visibilitychange`, `freeze`/`resume`, `timer-gap` (the page was throttled/suspended for that many ms), `segment-end` with its reason, and `gum-error` on restart.
- [ ] Play `/tmp/export/<sessionId>.mp4` around the 2:00–3:00 mark. Check for frozen video or missing audio while the map was up.

## d. Network loss
- [ ] Start /r (on the hotspot / car connectivity you normally use). Record ~1 minute; dot is green.
- [ ] Kill the hotspot (or drive into a dead zone). Dot turns amber within ~3–6 s. Keep recording 1–2 minutes.
- [ ] Restore the connection. The dot should return to green once the backlog uploads (watch how long that takes; it tells you uplink headroom).
- [ ] Hold to stop → "Saved" (only appears once the server has everything).
- [ ] Server: `missingSeqs: []`, and `export.js` reports `integrity: N/N` and `none missing`. Play the MP4 across the outage period.
- [ ] Bonus: repeat, but while offline close the browser/reload the page instead of stopping. Restore the connection and open **Notes** again. The earlier session's leftover chunks upload first (check `/api/sessions`). Expect up to ~3 s missing at the very end of the interrupted session.
