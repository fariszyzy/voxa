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
     - Routes Groq Whisper transcription through native UTF-8 `fetch` and `FormData`.
     - In **Arabic + English (mixed)** (`ar-en`) mode, Pass 1 calls `whisper-large-v3` with `language: null` and **only** non-Arabic dictionary terms (omitting the Arabic-first seed prompt and Arabic-script dictionary entries so English speech is not biased toward Arabic; full Unicode dictionary hints are still used for `ar` mode, Case B forced-`ar`, and final dictionary replacement).
       - Pure English fast path: when Pass 1 detects English with no Arabic letters, Voxa returns immediately (1 request).
       - 3rd-language misdetection (e.g., Urdu/Persian/Welsh): keeps genuine multi-word mixed Arabic+Latin text (at least 2 Arabic-letter words and 2 Latin-letter words) when clean and free of Urdu/Persian script (`پ چ ژ گ ک ھ ی ے ہ`), otherwise runs `en` (`large-v3`), `ar` (`large-v3`), and a prompt-free `whisper-large-v3-turbo` vote in parallel.
       - Arabic-labeled or Arabic-script Pass 1 output (even when 1–2 Latin acronyms appear): verifies in parallel with forced `en` (`large-v3`) and a prompt-free `whisper-large-v3-turbo` vote.
       - A deterministic 3-signal arbiter (`chooseBilingualCandidate`) compares subtitle-credit hallucinations, segment `avg_logprob` (with strong English overrides at `+0.18` even if shared-encoder `turbo` also picks Arabic), compression loops, and the independent turbo vote so mistranslated English recovers English while real Arabic and mixed speech stay intact.
       - In the borderline zone where English already equals or slightly beats Arabic (`0.0 <= logprobDiff < 0.18`) and both candidates have at least 3 words, a guarded Groq chat coherence tie-breaker (`openai/gpt-oss-20b`, 4.5s timeout) switches to English only on an explicit `EN` verdict and safely keeps Arabic on any uncertainty or failure.
     - Separates unambiguous Arabic subtitle boilerplate from sentence-ending trailing translator credits so legitimate Arabic uses of `ترجمة` / `تدقيق` are never flagged or truncated, strips trailing credits cleanly while preserving sentence punctuation (with or without a space after `.`), and keeps high-`no_speech_prob` silence hallucination filtering and prompt-echo guards.
     - Appends a compact, privacy-safe JSONL diagnostic log (trimmed to 200 lines; no API keys, file paths, or full transcripts) to `~/.voxa/bilingual-diag.log`.
     - Explicit **Arabic** (`ar`) mode retains `ARABIC_WHISPER_SEED` plus the dictionary hint.
     - Checks the text of each sentence and guards Groq Chat cleanup against translation, transliteration and lost language switches. Dictionary entries can still replace a spelling or restore a technical term such as `فوكسا` → `Voxa`.

## Arabic and English dictation

The old cleanup prompt forced Arabic prose whenever it detected an Arabic clause. Auto mode also treated any character in an Arabic Unicode block as a language signal, including `؟` and `٢`. Clean normally skips AI cleanup below seven words, with exceptions for corrections and lists. Whisper's language label describes the whole recording. The examples in this repository are transcription hints and test cases. Model training data is external to Voxa.

The cleanup override checks Arabic and Latin **letters** in each sentence. Digits, punctuation and Voxa's voice-break markers contribute no language evidence. A word in the other script makes a sentence mixed, and a switch between complete sentences also makes the recording mixed. Two words in a single-script sentence support a single-script decision. A stand-alone word, text containing only digits or punctuation, or text with letters from an additional script can take the ambiguous fallback. These are script checks. Latin letters can represent languages other than English, and the Arabic script is also shared by several languages.

In **Arabic + English (mixed)**, **Arabic**, and **Auto** when the transcript contains Arabic letters, standard AI cleanup can apply punctuation, capitalization, spacing and lists to mixed text. Voxa keeps the transcript if the output changes, drops or reorders its words, or if cleanup fails. Ambiguous text is kept without a cleanup request. Pure Arabic and Latin text can use normal style cleanup. Command Mode and Custom can carry out explicit translation instructions. Raw bypasses AI cleanup, and disabling AI cleanup uses local formatting.

| Transcript | Result |
|---|---|
| `راجع التقرير مع الفريق قبل ما تحدث API اليوم` | Mixed. Cleanup keeps `API` in Latin script. |
| `Please check the latest service logs بعدين before the meeting` | Mixed. Cleanup keeps `بعدين` in Arabic script. |
| `راجع الملف المرفق. Send it to the team.` | Mixed. The two sentences keep their own scripts. |
| `Please send the report by ٣٠ March، thanks.` | Latin-script text. The digits and comma do not make it mixed. |
| `٣٠، ٤٢؟` or `GitHub` | Ambiguous in mixed mode. Voxa uses the transcript as received. |

Cleanup works from the recognized text. A dictionary entry can correct a recurring misheard spelling. Missing words require a new recording.

## Updating from Upstream (`bennettc1213/voxa`)

```bash
git fetch upstream
git merge upstream/main
```

Because `main.js`, `preload.js`, and `index.html` are untouched, upstream updates merge cleanly. Only verify `package.json` retains `"main": "overrides/bootstrap.js"` and `"overrides/**"` in `build.files`.

## Testing and Local Packaging

```bash
node --test overrides/test.js
node overrides/build-local.js ./voxa-test.asar
```
