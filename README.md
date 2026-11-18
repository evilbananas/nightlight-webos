# NightLight for webOS

NightLight is a homebrew app for rooted LG TVs that turns Eye Comfort Mode (LG's blue light filter) on in the
evening and off in the morning. It can follow sunset and sunrise, optionally shifted by a number of minutes, or use
fixed on and off times.

Sunrise and sunset are determined from the TV's timezone setting. Since a timezone can cover a large area, you can
switch Location to Manual in the app and enter your latitude and longitude for better accuracy. The app shows the name
of the nearest town next to them. It looks this up on the TV in a list of places from [GeoNames](https://www.geonames.org/)
(CC BY 4.0), so the coordinates aren't sent anywhere.

![NightLight app showing Eye Comfort Mode status and schedule settings](docs/screenshot.png)

## Requirements

- A rooted LG webOS TV with [Homebrew Channel](https://github.com/webosbrew/webos-homebrew-channel) installed. Root
  lets the scheduler start by itself when the TV boots.
- Tested on webOS 10.3.1. Reports from other TVs and webOS versions are collected in
  [#5](https://github.com/evilbananas/nightlight-webos/issues/5). If you've tried it on yours, please add a comment
  there.

## Installing

### Homebrew Channel

1. In Homebrew Channel, open **Settings** and add this URL as an extra repository:

   ```text
   https://raw.githubusercontent.com/evilbananas/nightlight-webos/gh-pages/repo.json
   ```

2. Go back to the app list, select **NightLight**, and install it. Updates show up there too.

### Manual install

Download the latest `.ipk` file from the [Releases](https://github.com/evilbananas/nightlight-webos/releases) page,
then install it using one of the methods below.

#### Device Manager app

1. Install [webOS Dev Manager](https://github.com/webosbrew/dev-manager-desktop) on your computer and add your TV.
2. Open the **Apps** tab, click **Install**, and select the downloaded `.ipk` file.

#### webOS TV CLI tools

1. Install the [webOS TV CLI](https://webostv.developer.lge.com/develop/tools/cli-installation) and register your TV
   with `ares-setup-device`.
2. Install the package:

   ```sh
   ares-install org.nightlightwebos.app_<version>_all.ipk
   ```

### After installing

Open NightLight once on the TV. That launch sets things up so the schedule keeps running after a reboot without
opening the app again.

Updating NightLight removes its root access and stops the scheduler. Open the app once after each update to start it
again. If you don't, it starts again the next time the TV boots.

## Troubleshooting

If the app says it could not change Eye Comfort Mode, your TV model may not have that setting. You can check over
SSH:

```sh
luna-send -n 1 luna://com.webos.settingsservice/getSystemSettings '{"category":"picture","keys":["eyeComfortMode"]}'
```

Logs can be viewed over SSH with `journalctl | grep nightlight`, or in `/var/log/messages` on older firmware.
