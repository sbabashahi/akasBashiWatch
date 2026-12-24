# Akas Bashi: Zepp OS watch app

Akas Bashi turns an Amazfit watch into a remote viewfinder and shutter for a
Pixel's Google Camera. You see what the camera sees on your wrist, and you
take the photo from the watch. It is useful for group photos, shots from a
tripod, or any time the phone is out of reach.

The project has two parts that work together:

| Part | Repository | What it does |
| --- | --- | --- |
| Phone app | [sbabashahi/akasBashiAndroid](https://github.com/sbabashahi/akasBashiAndroid) | Captures Google Camera's viewfinder and presses its shutter |
| Watch app (this repository) | [sbabashahi/akasBashiWatch](https://github.com/sbabashahi/akasBashiWatch) | Shows the live preview and the shutter button on the watch |

Both are personal, sideloaded apps. They are not published in any store.
Install the phone app first.

## How it works

```
Google Camera on screen -> Akas Bashi phone app -> http://127.0.0.1:8765
  -> Side Service (inside the Zepp app) -> Bluetooth -> watch page
```

This Zepp OS Mini Program has two parts:

- **Side Service** (`app-side/`), which runs inside the Zepp app on the phone.
  While the watch page is open it downloads frames from the phone app and
  sends them to the watch, fetching the next frame while the current one is
  on its way. It stops by itself 6 seconds after the watch stops asking.
- **Watch page** (`page/`), which shows the preview at 2×: 288 × 384
  when the phone is upright, 384 × 288 when it is sideways. The round white
  button takes a photo after a 3 second countdown; the phone presses Google Camera's shutter.

Frames arrive already in the watch's own image format, so nothing is
converted on the way. The 144 × 192 frames favour detail over smoothness:
the preview runs at about 1.4 frames per second, limited by the Bluetooth
link.

## Requirements

- An **Amazfit Active Max** (Zepp OS, API level 4.2). Other watches are not
  supported.
- The **Zepp app** on the same Android phone as the
  [phone app](https://github.com/sbabashahi/akasBashiAndroid), with the
  watch paired.
- A **Zepp account**, for the developer tools.
- A computer with [Node.js](https://nodejs.org/) 22 and npm.

## Install the watch app

1. **Install the phone app first** and note its token: follow the
   [phone app's README](https://github.com/sbabashahi/akasBashiAndroid#install-the-phone-app).

2. **Get the code and its dependencies.**

   ```sh
   git clone https://github.com/sbabashahi/akasBashiWatch.git
   cd akasBashiWatch
   npm install
   ```

3. **Add the shared token.** Copy the example file and paste the
   `akasBashiToken` value from the phone project's `secrets.properties`.
   `shared/secrets.js` is git-ignored; never commit it.

   ```sh
   cp shared/secrets.example.js shared/secrets.js
   ```

   Then edit `shared/secrets.js`:

   ```js
   export const AKAS_BASHI_TOKEN = '<the same value as akasBashiToken>'
   ```

4. **Install the Zeus CLI and sign in** with your Zepp account.

   ```sh
   npm install -g @zeppos/zeus-cli
   zeus login
   ```

5. **Turn on Developer Mode in the Zepp app.** Open Profile → Settings →
   About and tap the Zepp icon 7 times. See the
   [Zepp docs](https://docs.zepp.com/docs/guides/tools/zepp-app/) if the
   menu has moved in your version of the app.

6. **Build and show the install QR code.** In the project folder run:

   ```sh
   zeus preview
   ```

   Choose **active-max** if it asks for a device. A QR code appears in the
   terminal.

7. **Scan it with the Zepp app.** In the Zepp app (version 10.x), open the
   Device tab → General → Developer Mode and tap the **+** icon to scan. The
   app installs on the watch.

8. **Open Akas Bashi on the watch.**

If `zeus preview` reports a problem with the app ID, create your own Mini
Program in the [Zepp developer console](https://console.zepp.com/) and put its
ID in `appId` in `app.json`.

## Use it

1. On the phone, open Google Camera in Photo mode. The phone app starts its
   server by itself when the camera opens, and stops it 5 seconds after you
   leave the camera.
2. Open Akas Bashi on the watch. The preview appears within a few seconds.
3. Press the round white button to take a photo. The watch vibrates and
   counts down 3, 2, 1; then the phone takes the photo and the watch shows
   "Photo taken". Leaving the app during the countdown cancels the photo.
4. Tap the preview to measure the next 100 frames: frames per second, and
   the median and worst download, transfer and frame-to-frame times.

When the preview stops, the status line says what to do on the phone:

| Message | What to do |
| --- | --- |
| Open the camera on phone | Open Google Camera, or bring it back to the front |
| Unlock your phone | Unlock the phone |
| Turn on Akas Bashi access | Turn on Akas Bashi camera access in Accessibility settings |

## Development notes

- `@zeppos/zml` is pinned to 0.0.43. Version 0.0.50 does not compile with the
  QuickJS compiler in Zeus CLI 1.10.3.
- That compiler also rejects a `return` inside `try/finally` in async
  functions; avoid the pattern.
- `zeus build` compiles only the watch files. Check the Side Service code
  too, for example by compiling `app-side.js` from the built package with the
  `qjsc` that comes with Zeus.

## License

[MIT](LICENSE)
