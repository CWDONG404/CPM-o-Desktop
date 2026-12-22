# Third-party notices

CPM-o Desktop is licensed under the [Apache License 2.0](LICENSE). That licence covers the code in
this repository. It does **not** cover the third-party material listed here, each item of which
stays under the terms of its own publisher. [NOTICE](NOTICE) is the short form of this file; where
the two differ in detail, this file is the one that was checked against upstream.

Four categories, in descending order of how much they obligate you:

1. material **redistributed inside this repository** — you receive it when you clone;
2. material **not distributed at all**, with the reason, because people keep looking for it;
3. material **fetched from its upstream host on first use** — never hosted or mirrored by us;
4. material **bundled into the installable application** but not into the repository.

Then trademarks, and then the ordinary package dependencies.

---

## 1. Redistributed in this repository

### 1.1 Preset reference audio

`packages/core/src/plugins/o5-adapter/assets/` — per-file provenance is in `VOICES-NOTICE.txt`
next to the files.

**AISHELL-3** — `zh-female-bright.wav` (speaker SSB0057), `zh-female-calm.wav` (SSB1135),
`zh-male-young.wav` (SSB1630), `zh-male-deep.wav` (SSB0273).

> AISHELL-3 is a multi-speaker Mandarin corpus by Beijing Shell Shell Technology Co., Ltd.,
> published as OpenSLR resource 93 (<https://www.openslr.org/93/>) under the Apache License,
> Version 2.0. **Modifications:** the clips here were selected from that corpus and converted to
> 16 kHz mono PCM16 WAV. No other change was made.

**Mozilla Common Voice 26.0 (en-GB)** — `en-female.wav` (speaker F029), `en-male.wav` (M022).

> Common Voice (<https://commonvoice.mozilla.org/>) is released under the Creative Commons CC0 1.0
> Universal public domain dedication. Attribution is not required; it is recorded here anyway.

`ref_minicpm_signature_fix.wav` is MiniCPM-o reference audio owned by this project and is covered
by the Apache License above.

### 1.2 Voice activity detection — `data/models/silero_vad.onnx`

Silero VAD v4, from **snakers4/silero-vad** (<https://github.com/snakers4/silero-vad>), used
unmodified. Licensed under the MIT License:

```
MIT License

Copyright (c) 2020-present Silero Team

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALING IN THE
SOFTWARE.
```

### 1.3 Wake word — `data/models/kws/`

A streaming Zipformer keyword-spotting model (`encoder` / `decoder` / `joiner` int8 ONNX plus
`tokens.txt`), published for [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) as
`sherpa-onnx-kws-zipformer-wenetspeech-3.3M-2024-01-01` by `pkufool`, used unmodified. Inference
runs through sherpa-onnx (Apache-2.0) and ONNX Runtime (MIT), both ordinary dependencies.

The upstream artifact declares **Apache License 2.0** for the model directory, and a sherpa-onnx
maintainer has confirmed on the issue tracker that this covers the whole directory.

One thing we could not resolve, recorded here rather than glossed over: the model was trained on
**WenetSpeech** (<https://wenet-e2e.github.io/WenetSpeech/>), whose corpus is offered "to download
for non-commercial purposes under a Creative Commons Attribution 4.0 International License".
Whether that restriction is intended to reach the trained weights is **not addressed by the
upstream publisher**, and the question has been asked upstream without an answer. We take the
Apache-2.0 declaration at face value. If the distinction matters for your use, you have two
inexpensive outs: turn the perception plugin off (the wake word is off by default anyway, and the
rest of the application does not depend on it), or point the keyword spotter at a model you have
cleared yourself.

### 1.4 Agent marks in the coding front door

`apps/coding-web/src/components/coding/AgentMark.tsx` and
`apps/coding-web/src/assets/agents/*.png` — the small per-agent marks shown next to a coding
agent's name.

The icon set (both the inline SVG path data and the PNGs) was taken from **Orca**
(<https://github.com/stablyai/orca>), an MIT-licensed desktop application for running coding agents
in parallel:

```
MIT License

Copyright (c) 2026 Lovecast Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALING IN THE
SOFTWARE.
```

**An MIT licence on an icon file is not a trademark licence.** The marks depict products belonging
to their respective owners, and they are used here for one purpose only: to show which agent is
doing the work. See [§5](#5-trademarks). The component already falls back to an initial for agents
it does not recognise, so removing a mark costs nothing functionally.

### 1.5 Interface typeface licence

`apps/admin-web/public/LXGW-WenKai-OFL.txt` is the SIL Open Font License 1.1 text that accompanies
**LXGW WenKai** (<https://github.com/lxgw/LxgwWenKai>). The font itself is not committed here; it
arrives as an npm dependency whose package is MIT-licensed and whose font binaries are OFL-1.1.

---

## 2. Face-recognition weights are not distributed

The perception plugin can trigger a rule when it recognises a face. The models it uses for that —
an SCRFD-500M detector and an ArcFace MobileFaceNet recogniser, from the InsightFace `buffalo_sc`
pack (<https://github.com/deepinsight/insightface>) — are **not in this repository, not in any
installer we build, and not downloaded for you**.

The reason is the licence. InsightFace's code is MIT, but its model zoo states plainly that

> **"ALL models are available for non-commercial research purposes only."**

and the project's own licence section extends that to both manually and automatically downloaded
models. That is incompatible with shipping them from an Apache-2.0 repository, and with most of the
reasons people install a desktop assistant. Commercial use requires a separate arrangement with
InsightFace.

So the split is: **the code that loads them is here, the weights are yours to obtain.**

If you want the feature:

1. Read InsightFace's licence and satisfy yourself that your use is non-commercial research.
2. Fetch the pack yourself — `node scripts/download-models.mjs face` does it, verifying a pinned
   SHA-256 and unpacking `det_500m.onnx` and `w600k_mbf.onnx` into `data/models/face/`. The script
   prints a manual download link if the network is in the way. **With no arguments it fetches all
   three model units, face included** — name the units you want if that is not what you mean.
3. Restart, or save the perception configuration once, and the trigger becomes available.

Nothing in the application downloads these at install time or at first run, and the desktop build
script refuses to package them even if they are sitting in the tree. Without them the face trigger
reports itself unavailable; the wake word, speech recognition, the voiceprint lock and everything
else are unaffected. **The face feature is deliberately not advertised as a product capability.**

The Live2D runtime and Live2D character artwork are likewise absent, for similar reasons — see
[docs/pet-live2d.md](docs/pet-live2d.md).

---

## 3. Fetched from upstream on first use

These are downloaded from public model hosts, verified against a checksum pinned in the source, and
cached in your data directory. We do not host, mirror or bundle them. Each is governed by its own
upstream model card; where the terms for redistribution were unclear we chose to have the client
download directly rather than redistribute, which is why they are in this section and not in §1.

| What | Upstream | Used for |
| --- | --- | --- |
| SenseVoice-Small int8 (2024-07-17) | FunAudioLLM / SenseVoice, as exported for sherpa-onnx | on-device speech recognition (default) |
| Paraformer-zh-small int8 (2024-03-09) | FunASR / ModelScope, as exported for sherpa-onnx | on-device speech recognition on machines with ≤ 8 GB RAM |
| Streaming Zipformer2-CTC small zh int8 (2025-04-01) | k2-fsa / icefall, as exported for sherpa-onnx | interim words while you are still speaking |
| CAM++ speaker verification | 3D-Speaker | the optional voiceprint lock |
| Text embedding models | whichever model you configure, via `@huggingface/transformers` | the vector half of hybrid retrieval |

Audio never leaves the machine for any of these; the download is of the model, not of your voice.

---

## 4. Bundled into the installable application

The packaged desktop application carries a runtime so that you do not have to install one:

| Component | Licence | Licence file in the package | Notes |
| --- | --- | --- | --- |
| **Node.js 22** | MIT (its own dependencies carry their own licences) | `node-LICENSE` | runs the application's server side |
| **CPython**, from [python-build-standalone](https://github.com/astral-sh/python-build-standalone) | PSF licence, plus the licences of the components it embeds | `python-LICENSE` | used by tools that need it |
| **libvips**, through [`sharp`](https://github.com/lovell/sharp) | **LGPL-3.0-or-later** | `libvips-NOTICE.md` | image processing, as a dynamically linked shared library — see §4.1 |
| **sharp** itself | Apache-2.0 | `sharp-LICENSE` | the Node binding in front of libvips |
| Native modules (better-sqlite3, sqlite-vec, onnxruntime-node, sherpa-onnx, the tokenizer) | each its own, all permissive | in each package's own directory inside the payload | prebuilt binaries selected per platform |

Those files, together with this repository's `LICENSE`, `NOTICE` and `THIRD-PARTY.md`, are copied
into the package at build time:

- macOS — `CPM-o Desktop.app/Contents/Resources/licenses/`
- Linux — `/opt/cpmo-desktop/resources/licenses/` (same path inside the portable `.tar.gz`)
- Windows — `%LOCALAPPDATA%\Programs\CPM-o Desktop\resources\licenses\`

The build fails outright if the libvips or the Python notice is missing, rather than shipping a
package without them.

The system WebView is used rather than bundled: WKWebView on macOS, WebKitGTK on Linux (dynamically
linked, installed by the system package manager), WebView2 on Windows under Microsoft's
redistribution terms.

### 4.1 libvips, and how to replace it

The image pipeline uses **libvips**, which is licensed under the **GNU Lesser General Public
License, version 3 or later**. It reaches the package through `sharp`'s platform package
(`@img/sharp-libvips-<platform>`) as a prebuilt shared library — `libvips-cpp.<version>.dylib` on
macOS, `.so` on Linux, `.dll` on Windows — **used unmodified**.

That package ships no separate `LICENSE` file; its README *is* its licence and provenance
statement, which is why it survives the build's payload pruning and is copied out as
`libvips-NOTICE.md` in the directories listed above. Complete corresponding source for libvips is
available from the upstream project at <https://github.com/libvips/libvips>, by version — the
version is in the library's own filename.

LGPL section 4 requires that you be able to **replace the library with your own version and relink
the work to it**. Because it is a plain dynamic library loaded by name, that takes one file copy:

1. Find the bundled one inside the installed application:

   ```sh
   find "<installation>/resources/app" -name 'libvips-cpp.*'      # macOS: Contents/Resources/app
   ```

   It sits in `…/node_modules/@img/sharp-libvips-<platform>/lib/`.

2. Build or obtain your own libvips of a compatible version. The Node binding next to it resolves
   the library **by its install name / SONAME**, so your build must keep the same one — on macOS
   `@rpath/libvips-cpp.<version>.dylib`, which means keeping the file name and, if you change the
   version, adjusting the install name with `install_name_tool -id` to match what the binding asks
   for (`otool -L` on the `.node` file shows exactly what that is; `patchelf --print-needed` on
   Linux).

3. Drop your library in place of the bundled one, keeping the file name.

4. Verify it loaded, using the Node runtime that ships with the application:

   ```sh
   # macOS: the runtime is Contents/MacOS/cpm-node and the payload Contents/Resources/app
   "<installation>/cpm-node" -e "console.log(require('<installation>/resources/app/node_modules/sharp').versions)"
   ```

   The `vips` field in the output is the version actually loaded — if it shows yours, the relinked
   application is using your build. Then start the application normally; image features (artifact
   thumbnails, image handling in a conversation) exercise the library.

On macOS the application is code-signed, and replacing a library inside a signed bundle invalidates
that signature; re-sign the bundle yourself (`codesign --force --deep --sign -` is enough for local
use) or run from the portable build.

Nothing in the application prevents any of this, and no part of the LGPL work is statically linked
into our code.

---

## 5. Trademarks

Apache-2.0 §6 grants no trademark rights, and this file grants none either.

- **Model and service names** (MiniCPM-o, OpenAI, Anthropic, and the gateways people point this at)
  appear because the application implements client-side compatibility with their protocols.
- **Coding agent names and marks** (§1.4) appear to identify which locally installed agent is
  running a task.
- **"ModelBest" and the ModelBest logo** are the marks of their owner and are not licensed by the
  Apache License above.

In every case the use is identification. No affiliation or endorsement is claimed, and no
third-party service credentials are included in this distribution.

---

## 6. Package dependencies

npm and crates.io dependencies are not vendored here; each carries its own licence in its package
metadata, and the exact set is pinned in the lockfiles. A full scan of the dependency tree found no
strong-copyleft, network-copyleft or non-commercial package — the licences are MIT, Apache-2.0,
ISC, BSD and similar, with the exceptions called out below and the LGPL library in §4.1.

Worth singling out:

- **`pixi-live2d-display`** (<https://github.com/guansss/pixi-live2d-display>) and **`pixi.js`**
  (<https://github.com/pixijs/pixijs>), both MIT, are what the Live2D companion renders through.
  They are lazily imported, so a user who stays on the built-in Orb character never loads them.
  **Disclosure:** although `pixi-live2d-display` declares MIT, its published package contains
  Live2D Inc. material — a type-definition file carrying Live2D's proprietary licence header, and a
  compiled copy of the Live2D Cubism Web Framework inside one of its bundles. That is an upstream
  inconsistency between declaration and contents, not something this project introduced; we note it
  rather than repeat the claim that every dependency is permissively licensed. Nothing from Live2D
  is vendored into this repository.
- **Tauri** and its stack are Apache-2.0 OR MIT; `tao` is Apache-2.0.
- A handful of transitive Rust crates reached through the CSS and directory-lookup chains are
  **MPL-2.0**, a file-level copyleft that is satisfied by using them unmodified.
- On Linux the shell links dynamically against the system GTK and WebKitGTK (LGPL-2.1), which the
  `.deb` declares as dependencies rather than bundling.
