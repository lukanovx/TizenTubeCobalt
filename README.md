# Cobalt TV (Custom Build)

A streamlined, personal Android TV build based on Google's [Cobalt](https://github.com/youtube/cobalt) runtime with built-in ad blocking, [SponsorBlock](https://sponsor.ajay.app/) support, and lightweight playback settings.

## Architecture

Instead of patching Chromium/Blink internals or loading remote userscripts from external CDNs, this build uses Cobalt's native extension points:

- **Document-start JS injection** via Cobalt's built-in `JsCommunicationHost` (`AddDocumentStartJavaScript`) using a locally bundled script.
- **Native Java↔JS bridge** via `CobaltJavaScriptAndroidObject` (`@CobaltJavaScriptInterface`) for SponsorBlock API requests, settings persistence, Auto Frame Rate, and Picture-in-Picture—requiring zero Blink CSP or Mojo patches.
- **Seek-safe AdBlock & SponsorBlock** with surgical InnerTube response filtering and no User-Agent spoofing.

## Features

- **Ad Blocker**: Removes video, feed, and Shorts ads without touching playback contexts or global `JSON.stringify`.
- **SponsorBlock**: Automatically skips sponsor segments via a cached native bridge without interfering with manual seeking.
- **Playback Settings**: Lightweight D-pad settings overlay (AdBlock, SponsorBlock categories, playback speed, Auto Frame Rate).

## Building

APKs are built via the GitHub Actions workflow in [`.github/workflows/build_apk.yaml`](.github/workflows/build_apk.yaml) (`workflow_dispatch`).

## Credits & Licensing

- Built on Google's [Cobalt](https://github.com/youtube/cobalt) (Apache-2.0 / BSD-3-Clause).
- Inspired by [reisxd/TizenTubeCobalt](https://github.com/reisxd/TizenTubeCobalt) and [SponsorBlock](https://sponsor.ajay.app/).
