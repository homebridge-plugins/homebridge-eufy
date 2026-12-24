# Change Log

Release notes for every version, newest first, as published on the
[releases page](https://github.com/homebridge-plugins/homebridge-eufy/releases).

## 5.1.1 (2026-12-24)

### New devices

- Robot vacuums in the Home app through Matter: start, pause, resume and send back to the dock.
- Water sensor (T8920) as a Leak Sensor, smoke alarms (T8931, T90S0) as a Smoke Sensor.
- Any lock the plugin can lock and unlock now shows in Home as a lock.

### Cameras

- Live view starts on many more cameras and HomeBase setups, including newer RTC cameras, battery cameras behind a station and a HomeBase running several cameras at once.
- Talkback works on cameras behind a HomeBase and on more doorbells.
- Recordings download from a HomeBase 3, and doorbell recordings from a HomeBase 2.
- Floodlights and spotlights switch on and off on more models.

### Security modes, locks and settings

- Home and Away work with a guest or admin account, and HomeKit sets the mode of the whole house as the eufy app does.
- Locks update their state and battery as soon as eufy reports a change.
- A setting change waits for the device's answer and shows when the device refuses it.
- Which features a device gets comes from what the device reports, not from its name or a model list. A control a device never had may disappear.

### Diagnostics

- "No picture" is now a guided repair: the page checks the camera, plays its video and walks you through the fix.
- A new test finds why motion alerts don't reach the Home app.

This is the 5.1 release. There is no 5.1.0 on npm. Built on mega-yfue/eufy-sdk 0.7.0. Every 5.1.0 beta's notes are in CHANGELOG.md.

## 5.1.0-beta.30 (2026-12-24)

### Cameras

- Live view works through a HomeBase that runs several cameras at once.
- Live view signs in again on its own when eufy's server refuses a call.
- PTZ cameras offer zoom and turn the way the eufy app shows them.
- The RTSP switch and the speaker volume apply again.
- Night-vision modes carry the names the eufy app uses.

### Locks, vacuums and mowers

- Lock battery level shows in Home, and a keypad that never answers is reported instead of left pending.
- RoboVac basin and filter tray read correctly, and mowers report the values the eufy app shows.

### All devices

- Events keep arriving after eufy's server goes quiet, as in the eufy app.
- Which features a device gets now comes from what the device itself reports, not a fixed model list. A feature a device never had may disappear.

Built on mega-yfue/eufy-sdk 0.7.0.

## 5.1.0-beta.29 (2026-12-22)

### Robot vacuums

- A eufy RoboVac can now be added to the Home app through Matter: start, pause, resume and send it back to its dock. Turn Matter on for the bridge, then add each vacuum on its own in Home with the code shown in the Homebridge log.

### Cameras

- Live view works again on the pet camera (T7200, T7203) and on the other older models the eufy app opens the same way.

Built on mega-yfue/eufy-sdk 0.7.0-beta.77.

## 5.1.0-beta.28 (2026-12-22)

### Sign-in

- On a phone, the captcha step now opens a letter keyboard, so a captcha with letters can be typed.

Built on mega-yfue/eufy-sdk 0.7.0-beta.76.

## 5.1.0-beta.27 (2026-12-22)

### Diagnostics

- Before downloading a live video capture, the page warns when the Home app never opened the live view, or when a plugin update is waiting, and offers to start another capture.
- Diagnostics now record whether the Home app receives the video, how Homebridge is installed (Docker, VM, network mode) and which video settings are on, so fewer setup questions are needed.

### Troubleshooting

- Known causes now cover floodlight lights not responding.

Built on mega-yfue/eufy-sdk 0.7.0-beta.76.

## 5.1.0-beta.26 (2026-12-22)

### Locks

- Lock commands sent over the local connection are no longer refused for being out of order.
- A lock attached to a HomeBase now shows its real locked or unlocked state.

### Cameras

- Live view on cameras using the newer connection starts more reliably, including when eufy's server is busy.
- Live view on battery cameras follows the same power rules as the eufy app.

### Doorbells, HomeBase and chimes

- Doorbell settings are saved the way the eufy app saves them.
- HomeBase and siren volume changes now land on the level you pick.
- The T8026 chime is recognised.
- Settings the device never reported now show their default instead of being blank.

Built on mega-yfue/eufy-sdk 0.7.0-beta.76.

## 5.1.0-beta.25 (2026-12-21)

### Cameras

- Live view no longer stalls when eufy's signalling server stops answering: the plugin moves to the next one after a few seconds.
- Live video from cameras on the newer connection no longer breaks up when packets arrive out of order.
- A station that repeats its handshake no longer disturbs the live view.

### Settings and modes

- A setting or mode change no longer gets lost when the cloud connection missed a subscription.
- The device's time zone now follows what the eufy cloud reports.

Built on mega-yfue/eufy-sdk 0.7.0-beta.63.

## 5.1.0-beta.24 (2026-12-21)

### Cameras

- Live view on a battery camera behind a station no longer stops after about 24 seconds.

Built on mega-yfue/eufy-sdk 0.7.0-beta.56.

## 5.1.0-beta.23 (2026-12-21)

### Cameras

- A camera tile shows the newest picture the plugin has, including one taken when a HomeKit Secure Video recording starts.
- A wired doorbell that keeps a backup battery, such as the E340, is treated as wired again: HomeKit Secure Video prebuffer is back and the false "went to sleep" notice is gone.
- Motion tracking is offered on more pan and tilt cameras.

### Lights

- The spotlight switch works on cameras where it did nothing, such as the T8425, T8441, T8442 and a standalone T8600.

### Locks

- The Smart Lock C220 (T8506) updates its state and battery in Home after every lock or unlock.
- Several lock or unlock commands in a row on the same lock no longer fail after the first one.

Built on mega-yfue/eufy-sdk 0.7.0-beta.55.

## 5.1.0-beta.22 (2026-12-21)

### Cameras

- Live view works again on cameras whose model carries a variant suffix, such as the eufyCam 2C (T8113-Z, T8113-V) behind a HomeBase 2.
- Turning a camera on or off no longer reports a 30 second timeout or holds up the next command to the same station.
- Talkback is offered on the Wired Doorbell 2K (T8200, T8201) and any camera whose eufy app live view has a talk button.
- The T8530 video lock is set up as a doorbell.

Built on mega-yfue/eufy-sdk 0.7.0-beta.44.

## 5.1.0-beta.21 (2026-12-21)

### Settings page

- Changing a device setting now says it needs **Save** to apply, and a failed save shows on the device page instead of out of sight.
- When a camera refuses a change, its control goes back to the value the camera actually kept.
- A device HomeKit cannot show says so on its tile, readable on a phone without hovering.
- Settings are laid out as one row each: name on the left, control on the right.

### Logs

- A warning that applies to several cameras is logged once at startup, listing all of them, instead of once per camera.

Built on mega-yfue/eufy-sdk 0.7.0-beta.34.

## 5.1.0-beta.20 (2026-12-19)

### Cameras

- Wired cameras that were treated as battery cameras (for example the eufyCam E330 Professional, the Indoor Cam T8400 and a wired E340) are now recognised from what the camera itself reports, so their live view no longer stops after the battery time limit.
- With several eufy devices on the same network, a camera no longer tries to connect to its neighbour instead of itself.
- Event pictures from doorbells and high-resolution cameras no longer cause a memory spike that could restart Homebridge on small machines.

Built on mega-yfue/eufy-sdk 0.7.0-beta.34.

## 5.1.0-beta.19 (2026-12-19)

### Security modes

- Home and Away work again when Homebridge signs in with a guest or admin account, which eufy refuses to switch the whole house for. The plugin now sets the station's own mode instead ([#1381](https://github.com/homebridge-plugins/homebridge-eufy/pull/1381)).
- A mode change shows "Setting Home…" in the Home app until the HomeBase confirms it, instead of a false failure warning and a "slow to respond" message in the Homebridge log ([#1383](https://github.com/homebridge-plugins/homebridge-eufy/pull/1383)).

### Plugin settings page

- A camera's eufy settings (motion detection, night vision, notification style) are now in its device panel ([#1379](https://github.com/homebridge-plugins/homebridge-eufy/pull/1379)).
- The setup assistant is gone: the device panels and the guided repair in Diagnostics cover what it did, and the page uses the full width of the settings window ([#1380](https://github.com/homebridge-plugins/homebridge-eufy/pull/1380)).

### Diagnostics

- When a HomeKit control fails, the log and the diagnostics file now say why, such as eufy refusing the request or a station not answering ([#1382](https://github.com/homebridge-plugins/homebridge-eufy/pull/1382)).

Built on mega-yfue/eufy-sdk 0.7.0-beta.27.

## 5.1.0-beta.18 (2026-12-18)

### Devices

- Locks update their state and battery as soon as eufy reports a change, without waiting for the next poll ([mega-yfue/eufy-sdk#812](https://github.com/mega-yfue/eufy-sdk/pull/812)).
- Devices shared with your account on their own show up again ([mega-yfue/eufy-sdk#814](https://github.com/mega-yfue/eufy-sdk/pull/814)).
- More cameras offer a live snapshot in the Home app ([mega-yfue/eufy-sdk#813](https://github.com/mega-yfue/eufy-sdk/pull/813)).
- The Omni S2 Pro and Omni E35 show their state right after startup ([mega-yfue/eufy-sdk#804](https://github.com/mega-yfue/eufy-sdk/pull/804)).
- Live view starts on more cameras that stream over eufy's newer connection ([mega-yfue/eufy-sdk#818](https://github.com/mega-yfue/eufy-sdk/pull/818), [mega-yfue/eufy-sdk#819](https://github.com/mega-yfue/eufy-sdk/pull/819)).

### Diagnostics

- When startup could not find all your devices, the log now says so plainly and what to do next ([#1369](https://github.com/homebridge-plugins/homebridge-eufy/pull/1369)).

Built on mega-yfue/eufy-sdk 0.7.0-beta.27.

## 5.1.0-beta.17 (2026-12-18)

### Devices

- Cameras show up again when one station does not answer during startup: since beta.10 that left every camera on "No Response" ([#1367](https://github.com/homebridge-plugins/homebridge-eufy/pull/1367)).
- Startup no longer waits forever on eufy's realtime connection ([#1367](https://github.com/homebridge-plugins/homebridge-eufy/pull/1367)).
- A station shared on its own with your account arms through its own guard mode ([#1365](https://github.com/homebridge-plugins/homebridge-eufy/pull/1365)).

### Diagnostics

- The support file says which station each device sits behind, and which version wrote the device list ([#1366](https://github.com/homebridge-plugins/homebridge-eufy/pull/1366)).

Built on mega-yfue/eufy-sdk 0.7.0-beta.23.

## 5.1.0-beta.16 (2026-12-18)

### Diagnostics

- The hub advice names the tvOS 26.6 setting that blocks remote access to Homebridge ([#1359](https://github.com/homebridge-plugins/homebridge-eufy/pull/1359)).

### Devices

- An entry sensor no longer shows low battery because of its motion sensor's flag ([#1363](https://github.com/homebridge-plugins/homebridge-eufy/pull/1363)).
- Faster start on accounts with many devices ([#1363](https://github.com/homebridge-plugins/homebridge-eufy/pull/1363)).

Built on mega-yfue/eufy-sdk 0.7.0-beta.22.

## 5.1.0-beta.15 (2026-12-17)

### Diagnostics

- Live video that does not work is now a guided repair instead of a capture. Tap the camera (in Diagnostics, or "No picture" on its page) and the page checks it is on, reachable and charged, plays its video, then walks you through the Home app. Each picture problem tries a fix by itself and undoes it if it did not help. A repair that works ends without a file to send ([#1349](https://github.com/homebridge-plugins/homebridge-eufy/pull/1349), [#1350](https://github.com/homebridge-plugins/homebridge-eufy/pull/1350)).
- When a newer plugin version is available, the guided repair offers it first ([#1353](https://github.com/homebridge-plugins/homebridge-eufy/pull/1353)).
- A camera that works at home but not away is checked during a mobile data test, and the page tells you when your Apple TV or HomePod cannot reach Homebridge ([#1354](https://github.com/homebridge-plugins/homebridge-eufy/pull/1354)).
- A new "No motion alert in the Home app" test finds whether the eufy app or the Home app keeps motion alerts off ([#1355](https://github.com/homebridge-plugins/homebridge-eufy/pull/1355), [#1356](https://github.com/homebridge-plugins/homebridge-eufy/pull/1356)).
- A preview that stays black because FFmpeg cannot run is now recorded as such in the diagnostics file ([#1351](https://github.com/homebridge-plugins/homebridge-eufy/pull/1351)).

### Devices

- A camera with a light or switches says on its page that the Home app groups them in the camera tile, and how to show them separately ([#1352](https://github.com/homebridge-plugins/homebridge-eufy/pull/1352)).
- Battery level is read for more battery cameras, and a standalone Wall Light Cam S100 can download its recordings ([#1357](https://github.com/homebridge-plugins/homebridge-eufy/pull/1357)).

Built on mega-yfue/eufy-sdk 0.7.0-beta.18.

## 5.1.0-beta.14 (2026-12-16)

### Cameras

- A camera that takes more than 10 seconds to start no longer fills the Homebridge log with "The write handler for the characteristic 'Selected RTP Stream Configuration' didn't respond at all". The plugin now answers Home as soon as the stream starts, and ends it if the camera never sends video ([#1343](https://github.com/homebridge-plugins/homebridge-eufy/pull/1343)).

Built on mega-yfue/eufy-sdk 0.7.0-beta.15.

## 5.1.0-beta.13 (2026-12-16)

### Lights

- The T8422 and T8424 floodlights now switch on and off from Home.
- Floodlights that report their switch in the newer format now show the right on/off state.

### Diagnostics

- A live-view diagnostics file now shows where a camera's RTC connection stops, so the "no live view" reports on newer cameras can be fixed instead of guessed ([#1341](https://github.com/homebridge-plugins/homebridge-eufy/pull/1341)).
- When the settings preview can't start (no FFmpeg, or too many streams already running), the diagnostics file now says why instead of showing nothing ([#1342](https://github.com/homebridge-plugins/homebridge-eufy/pull/1342)).

Built on mega-yfue/eufy-sdk 0.7.0-beta.13.

## 5.1.0-beta.12 (2026-12-14)

### Cameras

- On some Linux arm64 hosts, such as a virtual machine on an Apple M4, live view, previews and recordings could fail because the bundled FFmpeg crashed. The plugin now notices the crash, switches that host to a safe video encoding mode and tries again on its own ([#1340](https://github.com/homebridge-plugins/homebridge-eufy/pull/1340)).

Built on mega-yfue/eufy-sdk 0.7.0-beta.11, same as 5.1.0-beta.11.

## 5.1.0-beta.11 (2026-12-14)

### Locks

- Any lock the plugin can lock and unlock now shows in Home as a lock, not only the three models that were listed before. The Video Smart Lock S330 behind a HomeBase 3 is one of them ([#1331](https://github.com/homebridge-plugins/homebridge-eufy/pull/1331)).
- The Smart Lock C30 can add a permanent keypad passcode.

### Lights

- Floodlights with the newer light switch can be turned on and off from Home, and Home shows the change once the light confirms it.

### Cameras and recordings

- Talkback works on cameras attached to a HomeBase.
- Recordings download from a HomeBase 3, and doorbell recordings from a HomeBase 2.
- Turning a camera's privacy mode on or off no longer switches the wrong camera.
- The S1 shows up as a camera, not a light.

### Stations

- A station whose siren lists no HomeBase sound now sounds with the sounds it does list.
- HomeBase 3 internal storage is read, and a HomeBase 3 with no drive says so.

### Other

- Smart Sock and Sock Base report their readings to the plugin (not shown in Home yet).
- Faster sign-in to eufy's messaging, and a safer check on camera thumbnails.

Built on [mega-yfue/eufy-sdk 0.7.0-beta.11](https://github.com/homebridge-plugins/homebridge-eufy/pull/1339).

## 5.1.0-beta.10 (2026-12-11)

### Security mode

- A HomeKit security system now sets the mode of the station's whole house, as the eufy app does. Custom, schedule, geofence and off can still be shown but no longer set from HomeKit, and the log and the UI say so ([#1330](https://github.com/homebridge-plugins/homebridge-eufy/pull/1330)).

### Cameras

- Live view and talkback on RTC cameras go through the eufy app's own client. The SDK no longer needs node-datachannel.
- Night vision follows each camera's own modes.
- A battery camera that closes its connection to save power is logged as asleep, not as a fault.

### Settings and writes

- A setting change waits for the device's answer. A change the device never confirms shows as failed instead of a warning.
- The settings page waits long enough for a slow device to answer.

### Account

- The log and the dashboard warn when the plugin signs in with the account that owns the devices. Share them with a separate account as admin and sign in with that one.

Built on [mega-yfue/eufy-sdk 0.7.0-beta.3](https://github.com/mega-yfue/eufy-sdk/pull/685).

## 5.1.0-beta.9 (2026-11-19)

### Cameras

- Cameras that never report their on/off state, such as some eufyCam (T8162) units behind a HomeBase 3, get their Camera Enabled, Microphone and Speaker controls back. Their state follows the eufy app's own default until the camera reports it ([mega-yfue/eufy-sdk#677](https://github.com/mega-yfue/eufy-sdk/pull/677), [#1303](https://github.com/homebridge-plugins/homebridge-eufy/pull/1303)).

## 5.1.0-beta.8 (2026-11-19)

### Diagnostics

- A live-start diagnostics file now names which key exchange a HomeBase used, so a HomeBase whose cameras never start live view can be told apart without another round of questions. The eufy SDK pin moves to 0.6.0-beta.74 ([mega-yfue/eufy-sdk#678](https://github.com/mega-yfue/eufy-sdk/pull/678), [#1301](https://github.com/homebridge-plugins/homebridge-eufy/pull/1301)).

## 5.1.0-beta.7 (2026-11-18)

### Sensors

- Entry and motion sensors no longer show a stale battery percentage in the Home app. They only report "battery low", and an accessory paired with an older version kept the old percentage ([#1297](https://github.com/homebridge-plugins/homebridge-eufy/pull/1297)).

### Cameras

- A camera tile is no longer stuck on an old picture for two minutes after a motion event while another camera on the same HomeBase is being watched ([#1298](https://github.com/homebridge-plugins/homebridge-eufy/pull/1298)).

### Diagnostics

- A diagnostics file now names each device's firmware, HomeBases included ([#1299](https://github.com/homebridge-plugins/homebridge-eufy/pull/1299)), and keeps the HomeBase's key-exchange version on live-start records once the eufy SDK reports it ([#1300](https://github.com/homebridge-plugins/homebridge-eufy/pull/1300)).

## 5.1.0-beta.6 (2026-11-18)

### Cameras

- A camera light that eufy only reports, and that the plugin cannot switch, no longer raises a "control unavailable" warning on every start ([#1294](https://github.com/homebridge-plugins/homebridge-eufy/pull/1294)).
- Wall Light Cam S4 (T86C1) shows its own picture in the plugin's device list instead of a placeholder ([#1289](https://github.com/homebridge-plugins/homebridge-eufy/pull/1289)).

### Diagnostics

- A diagnostics file now names the plugin and eufy SDK versions that recorded it, including after an update or a rollback during the capture ([#1295](https://github.com/homebridge-plugins/homebridge-eufy/pull/1295)).

## 5.1.0-beta.5 (2026-11-18)

### Locks

- Lock and unlock commands reach smart locks that eufy addresses by product number, such as the C30 ([mega-yfue/eufy-sdk#668](https://github.com/mega-yfue/eufy-sdk/pull/668)), and locks without one ([mega-yfue/eufy-sdk#670](https://github.com/mega-yfue/eufy-sdk/pull/670)).

### Devices

- SmartTrack trackers are no longer treated as cameras ([mega-yfue/eufy-sdk#614](https://github.com/mega-yfue/eufy-sdk/pull/614)).

### Notifications

- A push connection that stays open but stops delivering is detected and reconnected, so notifications don't silently stop ([mega-yfue/eufy-sdk#471](https://github.com/mega-yfue/eufy-sdk/pull/471)).

## 5.1.0-beta.4 (2026-11-18)

### Live view

- A camera with no HomeBase now finds its way through eufy's servers the same way the eufy app does, so its live view can start when the camera is not reachable on your home network ([mega-yfue/eufy-sdk#667](https://github.com/mega-yfue/eufy-sdk/pull/667), [#1276](https://github.com/homebridge-plugins/homebridge-eufy/issues/1276)).

### Diagnostics

- When eufy refuses to sign a video connection for an RTC camera, the diagnostics file now says which server refused it ([mega-yfue/eufy-sdk#651](https://github.com/mega-yfue/eufy-sdk/pull/651)).

## 5.1.0-beta.3 (2026-11-17)

### Settings

- Settings changed after signing in now apply after a restart, without signing in again. This also fixes snapshots that never appeared after switching to the renamed plugin package ([#1282](https://github.com/homebridge-plugins/homebridge-eufy/pull/1282), [#1269](https://github.com/homebridge-plugins/homebridge-eufy/issues/1269)).
- A setting the camera never confirmed is no longer shown as saved ([mega-yfue/eufy-sdk#655](https://github.com/mega-yfue/eufy-sdk/pull/655)).

### Lights

- The spotlight of a Video Doorbell E340 or C45 attached to a HomeBase switches on again ([mega-yfue/eufy-sdk#661](https://github.com/mega-yfue/eufy-sdk/pull/661)).

## 5.1.0-beta.2 (2026-11-17)

### Notifications and sensors

- Entry and motion sensors warn of a low battery in the Home app ([#1280](https://github.com/homebridge-plugins/homebridge-eufy/pull/1280)).

## 5.1.0-beta.1 (2026-11-17)

### New devices

- eufy smoke alarms (T8931, T90S0) show up in the Home app as a Smoke Sensor ([#1279](https://github.com/homebridge-plugins/homebridge-eufy/pull/1279)).

## 5.1.0-beta.0 (2026-11-17)

### New devices

- The eufy water sensor (T8920) shows up in the Home app as a Leak Sensor ([#1274](https://github.com/homebridge-plugins/homebridge-eufy/pull/1274)).

### Live video and recordings

- HomeBase 2 stations whose cameras failed to connect with a "level-2 key derivation failed" error stream again (mega-yfue/eufy-sdk#650).
- Standalone cameras that refused the newer live-view handshake, like the Indoor Cam T8420, show a live picture (mega-yfue/eufy-sdk#606).
- The recordings stored on a HomeBase 3 can be read again (mega-yfue/eufy-sdk#654).
- A camera announcing an invalid network port no longer crashes the plugin (mega-yfue/eufy-sdk#622).

### Locks

- Wi-Fi smart locks like the C30, C32, C33 and FamiLock S3 respond to the plugin, including on EU accounts (mega-yfue/eufy-sdk#621).

### Settings and detection

- The motion detection switch on standalone cameras such as the T8442, T8170, T8171 and T8400 shows the right state and changes the setting the eufy app changes (mega-yfue/eufy-sdk#642).
- **Naming no longer decides what a device is.** A camera named "…Doorbell", "…Lock" or "…smoke…" no longer gets controls it doesn't have; locks, doorbells, pan-tilt cameras, spotlights and smoke alarms are recognised from eufy's own product description (mega-yfue/eufy-sdk#634, mega-yfue/eufy-sdk#636, mega-yfue/eufy-sdk#637, mega-yfue/eufy-sdk#638, mega-yfue/eufy-sdk#639).
- Siren, notification, live-view, audio, battery and camera settings only offer the values the product's own settings page offers, and are sent the way the eufy app sends them on that model (mega-yfue/eufy-sdk#647, mega-yfue/eufy-sdk#648, mega-yfue/eufy-sdk#649, mega-yfue/eufy-sdk#656, mega-yfue/eufy-sdk#657, mega-yfue/eufy-sdk#658).
