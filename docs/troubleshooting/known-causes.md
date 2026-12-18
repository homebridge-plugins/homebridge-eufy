# Known causes

Every problem resolved in an issue leaves one row here: what the user sees, what decides it, the cause, the
fix, and where the plugin now handles it by itself. Before opening an issue, find your symptom below and
try its fix. Most rows are handled by the [Diagnostics menu](/troubleshooting/using-diagnostics).

A row is a lead, not a verdict. The same symptom can have another cause, and a fix that held in one version
can stop holding in a later one. A match is confirmed only when the deciding evidence shows in a new
diagnostics file, on the versions the reporter runs.

- **Seen on**: the versions the cause was confirmed on, as `plugin / SDK / Homebridge / iOS (hub tvOS)`.
  The diagnostics file carries the first three; iOS and the Home hub's tvOS come from the reporter, and are
  asked only when the Home app or a hub is involved. `?` means not recorded yet.
- **Fixed in**: the first beta that carries the fix or its handling. Empty when the fix is on the user's
  side. A cause that shows again past this version is a regression and gets its own row.

| Symptom (user words) | Deciding evidence | Cause | Fix / reply | In product | Seen on | Fixed in | Issues |
|---|---|---|---|---|---|---|---|
| No live video, works in eufy app | session ends without video on a beta older than the latest | plugin or SDK bug already fixed | update to the latest beta | guide "update first" ([#1353](https://github.com/homebridge-plugins/homebridge-eufy/pull/1353)) | 5.0.x / ? / ? / ? | 5.1.0-beta.15 | [#1241](https://github.com/homebridge-plugins/homebridge-eufy/issues/1241), [#1296](https://github.com/homebridge-plugins/homebridge-eufy/issues/1296) |
| Capture empty or too short, no Home attempt | `live-preview-not-seen` only, no `live-video-selected` in window | the Home app never asked the plugin for video | run the guided camera repair | guide waits for a Home start ([#1349](https://github.com/homebridge-plugins/homebridge-eufy/pull/1349)) | 5.1.0-beta.11 / 0.7.0-beta.11 / 2.6.0-beta.22 / ? | 5.1.0-beta.15 | [#1329](https://github.com/homebridge-plugins/homebridge-eufy/issues/1329), [#1281](https://github.com/homebridge-plugins/homebridge-eufy/issues/1281) |
| Blurry live video | small `width`/`maxBitRate` asked by Home | Home's low bit rate | Always HD live video, then ignore Home bit rate | guide "blurry" repair ([#1349](https://github.com/homebridge-plugins/homebridge-eufy/pull/1349)) | ? | 5.1.0-beta.15 | [#1089](https://github.com/homebridge-plugins/homebridge-eufy/issues/1089) |
| Works at home, fails away | no start during a mobile data test | Home hub on another network than Homebridge | hub on the same router | away check ([#1354](https://github.com/homebridge-plugins/homebridge-eufy/pull/1354)) | ? | 5.1.0-beta.15 | [#1324](https://github.com/homebridge-plugins/homebridge-eufy/issues/1324) |
| Fails away, hub on the right network | no start during a mobile data test | Apple hub stops delivering remote requests | point to [HAP-NodeJS#1128](https://github.com/homebridge/HAP-NodeJS/issues/1128) | hub advice text ([#1359](https://github.com/homebridge-plugins/homebridge-eufy/pull/1359)) | ? / ? / ? / tvOS 26.6+ | upstream, open | upstream |
| Mobile data works, local fails | start and stream local, no picture | plugin bug, not the LAN | report | mobile data answer goes to the report ([#1349](https://github.com/homebridge-plugins/homebridge-eufy/pull/1349)) | ? | 5.1.0-beta.15 (handling only) | [#1224](https://github.com/homebridge-plugins/homebridge-eufy/issues/1224) |
| No motion alert in Home | `motion-detection` record present | Home app notifications off for the accessory | turn on in Home accessory settings | motion test ([#1355](https://github.com/homebridge-plugins/homebridge-eufy/pull/1355)) | ? | 5.1.0-beta.15 | [#1234](https://github.com/homebridge-plugins/homebridge-eufy/issues/1234) |
| No motion alert in Home | no `motion-detection` record when walking past | eufy per-mode notifications off on the account Homebridge uses | turn on in eufy app, active mode | motion test ([#1355](https://github.com/homebridge-plugins/homebridge-eufy/pull/1355)) | ? | 5.1.0-beta.15 | [#1114](https://github.com/homebridge-plugins/homebridge-eufy/issues/1114), [#1326](https://github.com/homebridge-plugins/homebridge-eufy/issues/1326) |
| Camera light or switch "missing" | representation has `camera.streaming` + light or `camera.controls` | Home groups them in the camera tile | Show as Separate Tiles | device panel hint ([#1352](https://github.com/homebridge-plugins/homebridge-eufy/pull/1352)) | ? | 5.1.0-beta.15 | [#1308](https://github.com/homebridge-plugins/homebridge-eufy/issues/1308) |
| Login loop, re-login fixes it | auth required after sign-in on a non-guest account | shared admin account | re-login with a guest account | none yet | ? | | [#1310](https://github.com/homebridge-plugins/homebridge-eufy/issues/1310) |
| Bundled FFmpeg crash | adaptation exits before output, bundled binary | FFmpeg build vs host | automatic fallback | preview decode failure recorded ([#1351](https://github.com/homebridge-plugins/homebridge-eufy/pull/1351)) | 5.1.0-beta.9 / 0.6.0-beta.75 / 2.5.0 / ? | 5.1.0-beta.12 (fallback), 5.1.0-beta.15 (record) | [#1316](https://github.com/homebridge-plugins/homebridge-eufy/issues/1316) |
| Every camera No Response, re-adding the bridge brings nothing back, an older beta works | `runtime-transport-degraded` with discovery incomplete, no devices published | one station not answering at startup made discovery drop every device | update | discovery keeps the devices ([#1367](https://github.com/homebridge-plugins/homebridge-eufy/pull/1367)) | 5.1.0-beta.10 to beta.16 / 0.7.0-beta.3 to beta.22 / 2.6.0-beta.26 / iOS 27.4 beta (tvOS 27.4 beta) | 5.1.0-beta.17 | [#1335](https://github.com/homebridge-plugins/homebridge-eufy/issues/1335) |
