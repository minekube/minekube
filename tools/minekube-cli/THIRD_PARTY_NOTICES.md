# Third-party notices

The `mk` CLI's code is bundled into one file; these packages stay npm dependencies of `minekube-cli` and are installed
with it, each with its own license files.

## OpenTUI

`mk dev`'s full-screen view draws with OpenTUI (`@opentui/core`, through `@effect/ui-opentui`). Its native library
comes as one prebuilt package per platform, `@opentui/core-<os>-<arch>[-musl]`, licensed `MIT AND LGPL-2.1-or-later`.

Copyright (c) 2025 opentui. MIT License: https://github.com/anomalyco/opentui/blob/main/LICENSE

### FFmpeg

The native library statically links a minimal, unmodified, decode-only build of FFmpeg 9.0.2 (MOV/MP4 demuxing, H.264
and AAC decoding, libswscale, libswresample), with GPL and nonfree components disabled. `mk` does not use it: OpenTUI
uses it for video, which `mk dev` never plays.

FFmpeg is licensed under the GNU Lesser General Public License version 2.1 or later (LGPL-2.1-or-later):
https://www.gnu.org/licenses/old-licenses/lgpl-2.1.html

- Source: https://ffmpeg.org/releases/ffmpeg-9.0.2.tar.xz
  (SHA-256 `8c3850283eb25fa026482078a04051e0be17347b09ef81a0849bec15a96e002e`)
- How the library is built and relinked with a modified FFmpeg: `FFMPEG-SOURCE.md` in each platform package, and
  OpenTUI's source at https://github.com/anomalyco/opentui (`packages/native/scripts/build-ffmpeg.ts`).

Each platform package carries `LICENSE-FFMPEG` and the licenses of the other libraries its native library links
(zlib, libwebp, lcms2, Yoga, Ghostty, stb, Wuffs, gdtoa, LLVM, MinGW-w64, Zig).
