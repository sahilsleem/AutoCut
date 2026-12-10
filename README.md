# AutoCut

**Turn clips into videos.**

AutoCut is an offline-first, AI-powered video editing application built for mobile (Android via Capacitor) and desktop web workflows. It transforms raw footage into **Long-form Horizontal (`16:9`)**, **Semantic Vertical (`9:16`)**, and **Shorts (`9:16`)** videos from one unified application.

It combines local speech transcription, computer-vision media analysis, semantic clip matching, automated draft timeline generation, aspect-aware framing, caption rendering, interactive timeline editing, and FFmpeg-based video export.

---

## What AutoCut Does

AutoCut provides **three** dedicated editing modes on the home screen:

### 1. Long-form Video (`16:9` Horizontal • AI Semantic Editing)

A landscape (`1920×1080`) voiceover-driven workflow designed for YouTube-style and documentary/storytelling content:

* Automatic speech transcription (on-device Whisper on Android or local server worker)
* Visual media analysis, scene descriptions, tags, and local OCR
* Semantic voiceover-to-footage matching with folder & alias normalization
* One-tap **Build my video** workflow (transcription → analysis → matching → automatic draft timeline)
* Multi-track timeline editing (reorder, trim, split, replace/relink, undo/redo)
* Interactive `16:9` preview with cover/contain framing, crop, pan, and zoom controls
* Voiceover & audio mixing, optional frame overlays, and deterministic `1920×1080` FFmpeg rendering

### 2. Semantic Vertical (`9:16` Portrait • AI Semantic Editing)

AutoCut's full semantic AI editing engine adapted natively to vertical `1080×1920` video for Reels, Shorts, and TikTok—rather than a stripped-down manual editor:

* Full reuse of the semantic AI pipeline (transcription, vision analysis, OCR, MiniLM semantic matching, and beat-aware draft timeline generation)
* Unified single-tap **Build my video** workflow with synchronous prepared-project commit and concurrency/cancellation guards
* Portrait `9:16` preview canvas and aspect-aware transform geometry handling landscape, portrait, square, and image assets without stretching or black-border leakage in cover mode
* Mathematically aligned preview framing and rendered FFmpeg/Python output geometry
* Native Android FFmpeg and desktop Python rendering at `1080×1920` (including unassigned timeline black-gap parity)
* Complete persistence, media blob, and undo/redo isolation from Long-form horizontal projects

### 3. Shorts (`9:16` Portrait • Manual Quick Edit)

A fast, manual `1080×1920` single-video short-form editor focused on rapid cutting and styled captions:

* Video trimming, splitting, and interactive timeline controls
* Frame-accurate seeking and playhead stepping
* Automatic/manual multi-line caption composition with styling, emphasis colors, fonts, and emoji rendering
* **Main** and **Curiosity** independent editing tabs (with Curiosity transition handling)
* Crop/zoom framing controls and `1080×1920` export

---

# Architecture

AutoCut shares core editing and rendering infrastructure while keeping semantic modes and manual Shorts cleanly structured:

```text
                         ┌─────────────────────┐
                         │       AutoCut        │
                         │    Unified Home UI   │
                         └──────────┬──────────┘
                                    │
          ┌─────────────────────────┼─────────────────────────┐
          │                         │                         │
┌─────────▼─────────┐   ┌───────────▼───────────┐   ┌─────────▼─────────┐
│  Long-form Video  │   │   Semantic Vertical   │   │      Shorts       │
│  16:9 (1920×1080) │   │   9:16 (1080×1920)    │   │  9:16 (1080×1920) │
└─────────┬─────────┘   └───────────┬───────────┘   └─────────┬─────────┘
          │                         │                         │
          └────────────┬────────────┘                         │
                       ▼                                      ▼
          ┌─────────────────────────┐             ┌───────────────────────┐
          │ Shared Semantic Editor  │             │     ShortsEditor      │
          │  (LongFormEditor.tsx)   │             │  • Trim / Split       │
          │ • Offline Transcription │             │  • Main / Curiosity   │
          │ • Vision & OCR Analysis │             │  • Styled Captions    │
          │ • Semantic Matching     │             │  • Emoji Overlay      │
          │ • Draft Timeline Engine │             │  • Frame Stepping     │
          │ • Aspect-Aware Framing  │             └───────────┬───────────┘
          └────────────┬────────────┘                         │
                       │                                      │
                       └──────────────────┬───────────────────┘
                                          ▼
                       ┌──────────────────────────────────────┐
                       │     Generalized Render Pipeline      │
                       │  • Native Android FFmpeg (Gap-Aware) │
                       │  • Desktop Python Render Engine      │
                       └──────────────────┬───────────────────┘
                                          ▼
                               ┌─────────────────────┐
                               │   Finished Video    │
                               │ 1920×1080 | 1080×1920│
                               └─────────────────────┘
```

---

# AI & Media Intelligence

Both **Long-form Video** and **Semantic Vertical** run on the same aspect-ratio-independent semantic engine:

**Voiceover Audio → Transcription → Visual & OCR Analysis → Entity & Folder Normalization → Semantic Matching → Draft Timeline Generation → Aspect-Aware Framing → FFmpeg Rendering**

This allows AutoCut to understand and assemble edits automatically:

* **What is being said and when:** Timed voiceover segments and word boundaries
* **What each clip shows:** Representative keyframe extraction, captions/tags, and local OCR text
* **How footage fits the narration:** Semantic similarity scoring, visual contrast/variety, and beat-aware clip durations
* **One-tap build lifecycle:** Tapping **Build my video** on an untranscribed voiceover sequences preparation, commits updated project data synchronously, and generates the draft timeline in a single flow

On Android, inference runs locally on-device via native Capacitor plugins (`NativeWhisper`, `NativeBlip`, `NativeMiniLM`, and `NativeFFmpeg`), with local Python worker scripts available under `server/` for desktop development and rendering.

---

# Framing & Video Processing

AutoCut processes video edits non-destructively from normalized project state and generates final media only at export time:

* **Supported Resolutions:** Strict format validation for **Horizontal (`1920×1080`, `16:9`)** and **Semantic Vertical (`1080×1920`, `9:16`)**, with legacy projects missing `resolution` defaulting safely to `16:9`
* **Aspect-Aware Crop & Pan Geometry:** Handles landscape, portrait, square, and image inputs across both `16:9` and `9:16` targets using shared framing calculations (`cover`, `contain`, `custom`, scale, and normalized pan bounds)
* **Preview/Render Parity:** Preview canvas transforms in `PreviewCanvas` mirror the FFmpeg and Python renderers (`renderFraming` and `ffmpegBuilder`) so exported framing matches what you edit
* **Audio, Overlays & Gap Handling:** Supports voiceover mixing, configurable frame overlays, and deterministic black filler segments for unassigned timeline gaps across both native Android FFmpeg and desktop Python rendering

---

# Caption Rendering (Shorts Mode)

In **Shorts**, captions are composed for final rendering rather than treated only as ephemeral preview markup:

* Automatic text wrapping and manual line breaks
* Multi-line captions with per-segment styling
* Conditional and color-based word emphasis
* Caption positioning, font selection, and emoji rendering
* Final `1080×1920` composition output

---

# Editing State & Persistence Isolation

AutoCut isolates editing state across every mode so projects never collide or overwrite each other:

### Long-form vs. Semantic Vertical Isolation
* **Independent Project Records:** Stored under separate IndexedDB keys (`current_project` for `16:9` horizontal and `current_vertical_project` for `9:16` semantic vertical)
* **Scoped Media & Safe Cleanup:** Vertical media blobs use mode-scoped keys (`vertical::`), and resetting or clearing one semantic mode only cleans up blobs/native paths exclusively owned by that mode
* **Mode & Lifecycle Guards:** Cross-mode JSON import validation, mode-isolated undo/redo history (`zundo`), session tokens, and in-flight async guards prevent stale operations from leaking across mode switches
* **Backward Compatibility:** Legacy `16:9` project files without explicit resolution metadata load seamlessly as horizontal projects

### Shorts Isolation
* **Main** and **Curiosity** operate independently inside `ShortsEditor`, maintaining separate captions, fonts, trim/segment state, and transition behavior without touching semantic Long-form or Semantic Vertical data

---

# Output Formats

| Mode | Target Resolution | Aspect Ratio | Editing Workflow |
| --- | --- | --- | --- |
| **Long-form Video** | `1920×1080` | `16:9` Horizontal | Voiceover + AI semantic assembly & full timeline editor |
| **Semantic Vertical** | `1080×1920` | `9:16` Portrait | Voiceover + AI semantic assembly & full timeline editor |
| **Shorts** | `1080×1920` | `9:16` Portrait | Fast manual quick edit, captions, emojis & Main/Curiosity modes |

---

# Technology

* **Frontend & State:** React 18, TypeScript, Vite, Tailwind CSS, Lucide Icons, Zundo (`undo`/`redo`), IndexedDB
* **Mobile Runtime & Native Plugins:** Capacitor 8 (Android), `@capawesome/capacitor-file-picker`, `@capacitor/filesystem`, `@richardaware74/capacitor-ffmpeg-kit`, local `NativeWhisper`, `NativeBlip`, `NativeMiniLM`, and `NativeFFmpeg` plugins
* **Desktop Processing Workers (`server/`):** Local Python transcription, vision, semantic matching, and FFmpeg render engine
* **Testing:** Vitest unit & integration suites (`src/**/*.test.ts`) and Python worker tests (`server/test_*.py`)

---

# Project Structure

```text
AutoCut/
├── src/
│   ├── App.tsx                  # Mode selection (Long-form, Semantic Vertical, Shorts)
│   ├── LongFormEditor.tsx       # Shared semantic editor (configured for horizontal or vertical)
│   ├── ShortsEditor.tsx         # Manual 9:16 Shorts editor (Main / Curiosity, captions, trim/split)
│   ├── components/              # PreviewCanvas, Header, RenderModal, RelinkModal, Timeline, etc.
│   ├── engine/                  # Schema, framing, validation, persistence, AI pipeline, FFmpeg builders
│   ├── platform/                # Android media & native/worker render dispatch
│   ├── state/                   # Mode-aware project store & buildVideo workflow orchestration
│   └── types/                   # Project, resolution, framing, media, and timeline TypeScript types
├── android/                     # Capacitor Android host & native AI/FFmpeg integration
└── server/                      # Local Python workers (transcribe, vision, matching, render_engine)
```

---

# Built By

**Sahil Saleem** — creator and maintainer of AutoCut

Instagram: `sahilsleem`  
GitHub: `sahilsleem`  
Email: `isahilsaleem@gmail.com`

---

## Project Status

**AutoCut v1.0 (with Semantic Vertical)**

AutoCut unifies **Long-form Video (`16:9`)**, **Semantic Vertical (`9:16`)**, and **Shorts (`9:16`)** into one offline-first application with shared semantic intelligence, mode-isolated persistence, and resolution-aware rendering.

---

## License

AutoCut is released under the MIT License. You are free to use, modify, distribute, and build upon the project, including for commercial purposes, subject to the terms of the license.

Copyright © 2026 Sahil Saleem
