# TizenTubeCobalt (Personal Fork)

A personal Android TV build of Google's [Cobalt](https://github.com/youtube/cobalt) with ad blocking, [SponsorBlock](https://sponsor.ajay.app/), video queuing, and a lightweight settings menu.

## Why this fork exists

1. **Android 11 MediaTek seek stalls:** Upstream Cobalt skips `MediaCodec.stop()` before `release()` on Android 11 to avoid a framework bug. On MediaTek OMX decoders (like `mt5895` Philips Android TVs), skipping `stop()` causes the old decoder to hold onto output Surface buffers too long, so the next decoder created on seek hits `InsufficientResources` / `MediaCodec::reclaim` and stalls video preroll for ~8-9 seconds. This build calls `stop()` before `release()` on healthy MediaTek OMX decoders so seeks finish in ~0.3s, while still keeping the upstream skip-stop guard if a decoder has already hit an error.
2. **Cleaner architecture:** Instead of patching Blink C++ (`document.cc`, `content_security_policy.cc`), maintaining custom Mojo/Starboard bindings, and loading an external userscript from jsDelivr on every boot, everything runs through Cobalt's built-in `JsCommunicationHost` (local embedded `cobalt_mod.js`) and `CobaltJavaScriptAndroidObject` (`ModBridge.java`). That keeps `third_party/blink/` and `starboard/` completely stock and makes rebasing upstream Cobalt much easier.

## Features

- **Ad Blocker:** Strips video, feed, masthead, and Shorts ads in-place without monkey-patching `JSON.stringify` or spoofing the User-Agent.
- **SponsorBlock:** Fetches and caches segments natively in Java (no CSP hacks) and skips segments without fighting manual seeks.
- **Video Queue:** Lightweight queue persisted in `localStorage` that auto-advances when the current video ends.
- **Playback Settings:** Playback speed, Hide Shorts, Auto Frame Rate, and an optional Disable AV1 (force VP9) fallback toggle.

## Remote Shortcuts

- **Open Settings / Manage Queue:** Hold **Back** for a moment, or press **Menu** or **Green**.
- **Add video to queue:** Highlight any video while browsing and press **Yellow**.
- **Skip to next queued video:** Press **Yellow** while watching a video.
- **Reorder queue items:** Open Settings, highlight a queued video, and press **Left** (move up) or **Right** (move down). Press **OK** to remove it.

## Building

APKs are built via GitHub Actions in [`.github/workflows/build_apk.yaml`](.github/workflows/build_apk.yaml). If you set the `ANDROID_KEYSTORE_BASE64` repo secret, CI signs every build with the same key so updates install cleanly over `adb install -r` without logging you out.

## Credits

- Built on Google's [Cobalt](https://github.com/youtube/cobalt) (Apache-2.0 / BSD-3-Clause).
- Inspired by [reisxd/TizenTubeCobalt](https://github.com/reisxd/TizenTubeCobalt) and [SponsorBlock](https://sponsor.ajay.app/).
