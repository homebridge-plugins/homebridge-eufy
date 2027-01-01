# Change Log

Release notes for every version, newest first, as published on the
[releases page](https://github.com/homebridge-plugins/homebridge-eufy/releases).

## 5.3.0-beta.1 (2027-01-01)

Same fixes as 5.2.1-beta.0, on the 5.3.0 beta channel.

### Home app shows what is true

- A command is reported as done only once the device answers. A camera or light that does not answer within 8 s now shows an error instead of the new state, and a queued command that timed out is never sent later.
- The security system shows a mode only after the station accepts it. An offline station is an error, not a success.
- A device that eufy reports offline shows No Response instead of its last value, the security system and lock included. An unreadable guard mode no longer shows as Disarmed.
- A low battery warning clears once a higher level is read.
- The siren reports a failed test as failed, and a docked vacuum is no longer sent a pause.

### Accessories stay put

- A device list that is incomplete or empty no longer removes accessories, so rooms and automations survive a short eufy cloud outage.

### Homebridge keeps running

- A mistake in the settings no longer stops Homebridge. A wrong device preference is ignored with a warning, and a setting the plugin cannot start with leaves its accessories in place as No Response until it is fixed. The polling interval is capped at 1440 minutes.
- The plugin tries again by itself after a failed start or when the settings screen holds the account at boot: after 10 s, 30 s, then every 5 minutes.

Built on mega-yfue/eufy-sdk 0.10.0-beta.0.

## 5.3.0-beta.0 (2027-01-01)

Opens the 5.3.0 beta channel. Same features as 5.2.0: its notes list everything 5.2 brought.

Built on mega-yfue/eufy-sdk 0.10.0-beta.0.

## 5.2.1 (2027-01-01)

### Home app shows what is true

- A command is reported as done only once the device answers. A camera or light that does not answer within 8 s now shows an error instead of the new state, and a queued command that timed out is never sent later.
- The security system shows a mode only after the station accepts it. An offline station is an error, not a success.
- A device that eufy reports offline shows No Response instead of its last value, the security system and lock included. An unreadable guard mode no longer shows as Disarmed.
- A low battery warning clears once a higher level is read.
- The siren reports a failed test as failed, and a docked vacuum is no longer sent a pause.

### Accessories stay put

- A device list that is incomplete or empty no longer removes accessories, so rooms and automations survive a short eufy cloud outage.

### Homebridge keeps running

- A mistake in the settings no longer stops Homebridge. A wrong device preference is ignored with a warning, and a setting the plugin cannot start with leaves its accessories in place as No Response until it is fixed. The polling interval is capped at 1440 minutes.
- The plugin tries again by itself after a failed start or when the settings screen holds the account at boot: after 10 s, 30 s, then every 5 minutes.

Built on mega-yfue/eufy-sdk 0.9.0.

## 5.2.0 (2027-01-01)

### Setup

- A guest account is no longer required at first setup: you can sign in with your own account. A guest account stays recommended, and the plugin says why.
- Each Homebridge install signs in as its own device, so two installs on one account no longer push each other out.
- Node.js 22.20+, 24.5+ or 26. A 32-bit host can stay on Node 22.

### Cameras and doorbells

- HomeKit Secure Video records on cameras that stream over RTC, and live view over RTC no longer drops right after its picture arrives.
- Cameras behind a HomeBase or an NVR start live the way the current eufy app does. Live audio plays on more cameras.
- New setting: "Smooth out uneven live video", for Wi-Fi cameras whose live view stutters. It is off by default.
- A camera's Camera Enabled switch can be turned off in its device settings, so a scene or Siri no longer switches the camera off by mistake.
- Detections at the edge of the picture trigger the motion, person and vehicle sensors, and a doorbell that recognises a face triggers the person sensor.
- Doorbells and cameras with two-way audio but no speaker switch, such as the T8210 and T8221, show the Talk button again.
- Battery cameras and doorbells no longer drain from the plugin's requests, and listing devices no longer wakes them.
- HomeBase 3 recordings are found on every channel. The T8214C is recognised.

### Snapshots

- The Live snapshot mode is gone. Cameras set to Live now use Refresh, and opening the plugin settings once saves that change.
- Refresh spaces its background stills per station, so live view starts without waiting for a still to finish.

### Security systems, locks and other devices

- An alarm clears in HomeKit on every way the eufy app can stop it, and the siren switch follows the real siren.
- A custom guard mode chosen in HomeKit is set on its station.
- The Smart Lock E31 and the T85F1, T85D2 and T85P1 locks show as a lock. T8520, T8501, T8503 and keypad locks lock and unlock the way the eufy app does.
- A command the device or the eufy cloud refuses is now reported as failed, instead of showing as done in Home.
- Identify on a vacuum plays its locate sound where the robot supports it, and the T2080A's clean commands are fixed.
- Settings follow eufy's December product data.

### Diagnostics

- A first discovery that did not complete is retried, and a short network drop is reported as a connection problem, not as missing devices.
- Vacuum commands, live previews that could not start and cut-short device lists are recorded in the diagnostics file.

Thanks to @martijnpoppen for the code review and to snowedin3 on Discord for the Refresh tests.

Built on mega-yfue/eufy-sdk 0.9.0. Every 5.2.0 beta's notes are on the releases page.

## 5.1.4 (2026-12-31)

#### Plugin

- The settings have a `name`, which Homebridge shows in its log for this plugin.
- ffmpeg-for-homebridge 2.2.3 and ws 8.23.4 fix the security advisories on tar and ws.

Built on mega-yfue/eufy-sdk 0.8.0.

## 5.1.3 (2026-12-27)

#### Devices

- Battery cameras and doorbells no longer drain while the plugin keeps sending requests: the P2P ping stops 30 minutes after it starts, as in the eufy app.
- Cameras behind a HomeBase or an NVR start live the way the current eufy app does.
- Settings follow eufy's December product data, which eufy updated for about half the products.
- T8520, T8501 and T8503 locks lock and unlock the way the current eufy app sends it. T85F0, T85F1, T85D2 and T85P1 are recognised as locks.
- The doorbell chime volume follows the range the device reports.
- A station without a battery no longer shows a charge level.
- The T2080A vacuum's clean commands are fixed.

Built on mega-yfue/eufy-sdk 0.8.0.

## 5.1.2 (2026-12-25)

#### Package

- The package now carries its changelog, with every 5.1 change listed under 5.1.1.

Same code as 5.1.1. Built on mega-yfue/eufy-sdk 0.7.0.

## 5.1.1 (2026-12-24)

The 5.1 release. There is no 5.1.0 on npm. Built on mega-yfue/eufy-sdk 0.7.0.

### New devices

- Robot vacuums in the Home app through Matter: start, pause, resume and send back to the dock. Turn Matter on for the bridge, then add each vacuum in Home with the code shown in the Homebridge log.
- Water sensor (T8920) as a Leak Sensor, smoke alarms (T8931, T90S0) as a Smoke Sensor.
- Any lock the plugin can lock and unlock shows in Home as a lock, such as the Video Smart Lock S330 behind a HomeBase 3. The T8530 video lock is set up as a doorbell.
- The T8026 chime is recognised. SmartTrack trackers are no longer treated as cameras, and the S1 shows up as a camera, not a light.

### Live view

- Live view starts on many more cameras and HomeBase setups: newer RTC cameras, standalone cameras reached through eufy's servers, HomeBase 2 stations that failed key derivation, a HomeBase running several cameras at once, the pet camera (T7200, T7203) and models with a variant suffix such as the eufyCam 2C (T8113-Z, T8113-V).
- Live view on RTC cameras goes through the eufy app's own client, no longer needs node-datachannel, moves to the next signalling server when one stops answering, and signs in again when eufy's server refuses a call.
- Battery cameras follow the eufy app's power rules. A battery camera behind a station no longer stops after about 24 seconds, and a camera that closes its connection to save power is logged as asleep, not as a fault.
- Wired cameras once treated as battery cameras (eufyCam E330 Professional, Indoor Cam T8400, a wired E340) are recognised from what the camera reports, so their live view no longer stops at the battery limit and the E340 gets its HomeKit Secure Video prebuffer back.
- With several eufy devices on the same network, a camera no longer connects to its neighbour.
- A camera that takes more than 10 seconds to start no longer floods the log with "didn't respond at all" write handler warnings.
- On Linux arm64 hosts where the bundled FFmpeg crashes, such as a VM on an Apple M4, the plugin switches to a safe encoding mode and retries.

### Cameras

- Talkback works on cameras behind a HomeBase, on the Wired Doorbell 2K (T8200, T8201) and on any camera whose eufy app live view has a talk button.
- Recordings download from a HomeBase 3 and a standalone Wall Light Cam S100, and doorbell recordings from a HomeBase 2.
- A camera tile shows the newest picture the plugin has, and is no longer stuck on an old one while another camera on the same HomeBase is watched. More cameras offer a live snapshot.
- Floodlights and spotlights switch on and off on more models (T8422, T8424, T8425, T8441, T8442, T8600, E340 and C45 behind a HomeBase), and show the state the light confirms.
- PTZ cameras offer zoom and turn the way the eufy app shows them, and motion tracking is offered on more of them.
- Night vision follows each camera's own modes and names. The RTSP switch and the speaker volume apply.
- Privacy mode no longer switches the wrong camera, and cameras that never report their on/off state get their Camera Enabled, Microphone and Speaker controls back.
- Event pictures from doorbells and high-resolution cameras no longer cause a memory spike that could restart Homebridge.

### Security modes

- A HomeKit security system sets the mode of the station's whole house, as the eufy app does. Custom, schedule, geofence and off can be shown but not set from HomeKit.
- Home and Away work with a guest or admin account, by setting the station's own mode, and a station shared on its own arms through its own guard mode.
- A mode change shows "Setting Home…" until the HomeBase confirms it, instead of a false failure warning.

### Locks

- Locks update their state and battery as soon as eufy reports a change, and the battery level shows in Home.
- Wi-Fi locks such as the C30, C32, C33 and FamiLock S3 respond, including on EU accounts, and so do locks addressed by product number or without one.
- A lock behind a HomeBase shows its real state, commands in a row no longer fail after the first, and a keypad that never answers is reported instead of left pending. The C30 can add a permanent keypad passcode.

### Sensors, vacuums and stations

- Entry and motion sensors report low battery in Home, without a stale percentage or a false low from the motion sensor's flag.
- RoboVac basin and filter tray read correctly, mowers report the values the eufy app shows, and the Omni S2 Pro and Omni E35 show their state right after startup.
- HomeBase 3 internal storage is read. HomeBase and siren volume land on the level you pick, and a siren with no HomeBase sound uses the sounds it lists.
- Smart Sock and Sock Base report their readings to the plugin (not shown in Home yet).

### Settings

- Which features a device gets comes from what the device reports, not from its name or a model list. A control a device never had may disappear.
- Settings only offer the values the product's own eufy settings page offers, and are sent the way the eufy app sends them.
- A setting change waits for the device's answer: a change it refuses or never confirms shows as failed and the control goes back to the value the device kept. Settings the device never reported show their default.
- Settings changed after signing in apply after a restart without signing in again, which also fixes missing snapshots after the package rename.
- A change is no longer lost when the cloud connection missed a subscription, and the device time zone follows the eufy cloud.

### Startup and notifications

- Faster start on accounts with many devices, and devices shared with your account on their own show up.
- Notifications and events keep arriving when eufy's push connection stays open but stops delivering, or eufy's server goes quiet.

### Plugin settings page

- A camera's eufy settings (motion detection, night vision, notification style) are in its device panel. The setup assistant is gone and the page uses the full window width.
- A setting change says it needs **Save**, a failed save shows on the device page, and settings are laid out one per row.
- A device HomeKit cannot show says so on its tile. A camera with a light or switches says how to show them separately from the camera tile.
- On a phone, the captcha step opens a letter keyboard.

### Diagnostics

- "No picture" is a guided repair: the page checks the camera is on, reachable and charged, plays its video, walks you through the Home app, offers a newer plugin version first, and tests away-from-home access over mobile data.
- A "No motion alert in the Home app" test finds whether the eufy app or the Home app keeps motion alerts off.
- The log and the dashboard warn when the plugin signs in with the account that owns the devices, say why a HomeKit control failed, say plainly when startup could not find all devices, and log a warning that applies to several cameras once.
- The diagnostics file records plugin and SDK versions, firmware, the station behind each device, the HomeBase key exchange, where an RTC connection stops, why a preview could not start, whether Home receives the video, and how Homebridge is installed.
- Known causes cover floodlights not responding and the tvOS 26.6 setting that blocks remote access to Homebridge.
