# Voxa Local Overrides (Windows Elevation + Arabic/English Mixed Speech)

All custom fixes live inside this isolated `overrides/` directory so upstream merges from `bennettc1213/voxa` stay conflict-free.

## Minimal Upstream Touchpoint

Only **two lines** in `package.json` reference this folder:
- `"main": "overrides/bootstrap.js"`
- `"build.files"` adds `"overrides/**"`

`main.js`, `preload.js`, and `index.html` remain **100% unmodified**.

## What This Folder Fixes

1. **Windows UIPI / Elevation Mismatch (`overrides/elevate.js`, `overrides/bootstrap.js`)**
   - **Root cause:** `Voxa.exe` launched at Medium/Standard Integrity (`S-1-16-8192`), so its `hold.ps1` `WH_KEYBOARD_LL` keyboard hook and `keybd_event` paste calls were blocked by Windows UIPI whenever an elevated (High Integrity, `S-1-16-12288`) app like T3 Code had focus.
   - **Fix:** Before `main.js` claims `app.requestSingleInstanceLock()`, `bootstrap.js` checks Windows Mandatory Integrity Level (`whoami /groups`). If running at standard integrity, it relaunches Voxa elevated via `Start-Process -Verb RunAs` with a `--voxa-elevated-attempt` loop guard (falling back gracefully if UAC is declined or `--no-elevate` / `VOXA_NO_ELEVATE=1` is passed). It also cleans up previous `hold.ps1` / `overlay.ps1` watchers on restart so orphaned PowerShell processes do not accumulate.

2. **Arabic + English Code-Switching (`overrides/bilingual.js`, `overrides/renderer-patch.js`)**
   - **Root cause:** Upstream lacked Arabic / mixed Arabic+English language options, saved `lang="en"`, used `whisper-large-v3-turbo` (4-layer pruned decoder), stripped Arabic characters from Whisper `prompt` hints, passed hints through CP437 `cmd.exe`, used ASCII-only `\b` in dictionary replacement, and sent English-only AI cleanup prompts that translated Arabic speech into English or left phonetic transliterations in Arabic script.
   - **Fix:**
     - Injects **Arabic + English (mixed)** (`ar-en`) and **Arabic** (`ar`) into Settings → Language at runtime without touching `index.html`.
     - Routes Groq Whisper transcription through native UTF-8 `fetch` + `FormData`, using `whisper-large-v3` with bilingual conditioning, 3rd-language misdetection fallback to `ar`, prompt-hallucination guard on silence, and Unicode-safe dictionary replacement.
     - Augments Groq Chat dictation-cleanup requests with a strict bilingual `system` prompt that preserves Arabic primary prose while keeping/restoring spoken English words and technical terms in English Latin script (while leaving Command Mode untouched).

## Updating from Upstream (`bennettc1213/voxa`)

```bash
git fetch upstream
git merge upstream/main
```

Because `main.js`, `preload.js`, and `index.html` are untouched, upstream updates merge cleanly. Only verify `package.json` retains `"main": "overrides/bootstrap.js"` and `"overrides/**"` in `build.files`.

## Testing and Local Packaging

```bash
node --test overrides/test.js
node overrides/build-local.js
```
