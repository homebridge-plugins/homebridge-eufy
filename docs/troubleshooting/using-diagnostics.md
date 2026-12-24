# The Diagnostics menu

**Diagnostics** is in the plugin's settings page. It asks "What is going wrong?" and offers one
tile per area. Most tiles start a capture that ends on a diagnostics file. Live video and motion
instead start a guided repair, which tries the known fixes first and only offers the file when none of
them worked.

Point a user to the tile that names their symptom. They do not need to read anything else first.

| The user says | Send them to | What happens |
| --- | --- | --- |
| A camera shows no picture, a black screen, or a bad picture in the Home app | **Black screen or live video problem**, or **No picture** on the camera's page | [Guided camera repair](#guided-camera-repair) |
| Live view works at home, not away | Same as above, then **It works at home, not away** under the pictures | [Away from home](#away-from-home) |
| Motion never reaches the Home app | **No motion alert in the Home app**, or **No motion alert** on the device's page | [Motion test](#motion-test) |
| A light or switch of a camera is missing in the Home app | The camera's page in the dashboard | [Grouped tiles](#grouped-tiles) |
| The plugin does not start, or sign-in fails | **Startup or authentication** | A capture |
| A device is missing or wrong in the Home app | **Missing or incorrect device** | A capture |
| A lock, light or switch shows the wrong state | **Control or state mismatch** | A capture |
| Event recordings are missing or do not play | **Missing or unplayable event recording** | A capture |
| The settings page itself misbehaves | **Dashboard or setup interface** | A capture |
| Anything else | **Something else** | A capture |

## A capture

Picking a tile starts recording what that area does. The user reproduces the problem, then presses
**Finish**, which downloads an encrypted `.eufysupport.gz` file to attach to the GitHub issue. The page
can be closed meanwhile: the capture keeps running until it is finished or expires. See
[Collecting diagnostics safely](/troubleshooting/collecting-diagnostics) for what the file holds.

## Guided camera repair

The page shows four phases (Check, Device, Home app, Result) and always says what it waits for. The user
may switch to the Home or eufy Security app and back, or reload the page: the repair resumes on the step
it reached.

1. **Update first.** When Homebridge offers a newer plugin version, the page suggests updating before
   anything else, with **Continue anyway** to go on. It never shows for a plugin installed from a local
   folder.
2. **Check.** A camera that is off, unreachable or almost out of battery is named, with the action, and the
   page goes on by itself once it is back.
3. **Camera video.** The camera's own video plays in the page. When it shows, a 10 second countdown moves
   on; **Black or frozen picture** says otherwise.
4. **No video in the page.** The user is asked whether the eufy Security app shows it.
   - **Yes:** the plugin restarts, then the video is tried again. Still nothing: the user checks that the
     account Homebridge signs in with can see the camera (sharing from the owner account). Still nothing:
     the report.
   - **No:** the camera itself is at fault. The user restarts it and checks its Wi-Fi. Still nothing: the
     page sends them to eufy support, not to a GitHub issue.
5. **Home app.** The user opens the camera in the Home app and comes back. **I opened it, nothing happens**
   covers a Home app that never asks the plugin for video ("No Response" check, then the report).
6. **What they saw.** Six pictures to compare against: sharp, blurry, blocks or lines, jumps or freezes,
   very slow to show, no picture. The page shows what the plugin measured beside them: the size and rate the
   Home app asked for, and how long the first picture took.
   - **Blurry:** tries Always HD live video, then Ignore the Home app's bit rate limit.
   - **Blocks or lines:** tries Smaller live video packets.
   - **Jumps or freezes, very slow:** tries Send camera video unchanged, then turns hardware encoding off.
   - **Very slow** with a measured camera wake-up: explained as normal for that camera, nothing changed.
   - **No picture** while video was sent: a mobile data test, then the report.

   Each try changes one setting, restarts the plugin and asks **Better** or **The same or worse**. A setting
   that did not help is undone at once. At most two are tried.
7. **Result.** A repair that worked ends with nothing to send. **It comes back now and then** starts a
   capture of that camera that keeps recording until the user finishes it when the problem returns. Only
   when nothing worked does the page offer **Get the report**.

A plugin that does not run as a child bridge cannot restart itself; the page then asks the user to restart
Homebridge and press **Done**.

## Away from home

Under the pictures, **It works at home, not away** starts a mobile data test: Wi-Fi off, open the camera in
the Home app, Wi-Fi back on, back to the page. The plugin checks what reached it during the test:

- **Nothing:** the Home hub (Apple TV or HomePod) never reached Homebridge.
- **A request from outside the network of Homebridge:** the hub sits on another network.
- **A request from the local network:** the hub relays fine, and a picture seen there ends as working.

The first two show where to see the hub in the Home app, with **Test again**.

An Apple TV on tvOS 26.6 or later is known to stop delivering remote requests to Homebridge at all
([HAP-NodeJS#1128](https://github.com/homebridge/HAP-NodeJS/issues/1128)). It looks exactly like the
**Nothing** case. If the hub is on the right network, point the user to that upstream issue.

## Motion test

The user picks the device, walks past it and comes back. The page waits up to two minutes for a motion
event from it.

- **Motion received:** the plugin works, so the Home app's notifications for that accessory are off. The
  page shows where to turn them on. **They are already on** leads to the report.
- **Nothing:** the eufy Security app does not send motion for that device in the active mode. The page
  shows where to turn notifications on, on the account Homebridge uses, then tests again. Still nothing
  leads to the report.

## Grouped tiles

The Home app groups a camera's light and switches inside the camera tile. A camera exposed with them says
so on its page in the dashboard, with the path to **Show as Separate Tiles**. If the control is not in the
page's **Exposed as** list, splitting will not add it: that is a capture under **Missing or incorrect
device**.

## Reading a report

The file of a guided repair carries every answer and step in order, beside the plugin's own records. In a
triage, read the step it ended on first: the answers tell what was already tried, so the reply does not ask
the user to do it again.
