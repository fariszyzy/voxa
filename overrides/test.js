'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const elevate = require('./elevate');
const bilingual = require('./bilingual');
const { classifyDictation } = require('./dictation-language');
const { buildRendererPatchScript } = require('./renderer-patch');

test('elevate: detects High/System IL from whoami /groups', () => {
  assert.equal(
    elevate.isElevatedWin32({
      platform: 'win32',
      execFileSync: () => 'Mandatory Label\\High Mandatory Level Label S-1-16-12288',
    }),
    true
  );
  assert.equal(
    elevate.isElevatedWin32({
      platform: 'win32',
      execFileSync: () => 'Mandatory Label\\System Mandatory Level Label S-1-16-16384',
    }),
    true
  );
  assert.equal(
    elevate.isElevatedWin32({
      platform: 'win32',
      execFileSync: () => 'Mandatory Label\\Medium Mandatory Level Label S-1-16-8192',
    }),
    false
  );
});

test('elevate: skips when flags or env are set (prevents loops)', () => {
  assert.equal(elevate.shouldSkipElevation(['Voxa.exe', '--voxa-elevated-attempt'], {}), true);
  assert.equal(elevate.shouldSkipElevation(['Voxa.exe', '--no-elevate'], {}), true);
  assert.equal(elevate.shouldSkipElevation(['Voxa.exe'], { VOXA_NO_ELEVATE: '1' }), true);
  assert.equal(elevate.shouldSkipElevation(['Voxa.exe'], {}), false);
});

test('elevate: relaunches and exits when standard IL, falls back cleanly on cancel', () => {
  let exited = null;
  const ok = elevate.ensureElevatedOrContinue({
    platform: 'win32',
    argv: ['Voxa.exe'],
    env: {},
    isElevatedWin32: () => false,
    relaunchElevated: () => ({ launched: true }),
    exitFn: (code) => {
      exited = code;
    },
  });
  assert.equal(ok.relaunched, true);
  assert.equal(exited, 0);

  let exitedOnFail = null;
  let logged = '';
  const fail = elevate.ensureElevatedOrContinue({
    platform: 'win32',
    argv: ['Voxa.exe'],
    env: {},
    isElevatedWin32: () => false,
    relaunchElevated: () => ({ launched: false, error: 'User cancelled UAC' }),
    exitFn: (code) => {
      exitedOnFail = code;
    },
    logFn: (m) => {
      logged = m;
    },
  });
  assert.equal(fail.relaunched, false);
  assert.equal(fail.elevated, false);
  assert.equal(exitedOnFail, null);
  assert.match(logged, /User cancelled UAC/);
});

test('bilingual: sanitizeDictHint preserves Arabic and English terms', () => {
  const hint = bilingual.sanitizeDictHint([
    { from: 'فوقسر', to: 'Voxa' },
    { from: 'تي ثري', to: 'T3 Code' },
    { from: 'test', to: 'مرحبا' },
    { from: 'dup', to: 'voxa' },
  ]);
  assert.equal(hint, 'Voxa, T3 Code, مرحبا');
});

test('bilingual: applyUnicodeDict replaces Arabic and English phrases with Unicode boundaries', () => {
  const dict = [
    { from: 'فوقسر', to: 'Voxa' },
    { from: 'تثريتك', to: 'T3 Code' },
    { from: 'claude code', to: 'Claude Code' },
  ];
  const input = 'عندما أحاول فوقسر على تثريتك مع claude code';
  const out = bilingual.applyUnicodeDict(input, dict);
  assert.equal(out, 'عندما أحاول Voxa على T3 Code مع Claude Code');
});

test('bilingual: parseGroqTranscriptionCmd and parseGroqChatCmd parse upstream curl commands', () => {
  const txCmd =
    'curl -s -S -X POST https://api.groq.com/openai/v1/audio/transcriptions -H "Authorization: Bearer gsk_test123456789012345678" -F "model=whisper-large-v3-turbo" -F "response_format=text" -F "language=en" -F "prompt=Voxa" -F "file=@C:\\Users\\Admin\\.voxa\\hold.wav"';
  const tx = bilingual.parseGroqTranscriptionCmd(txCmd);
  assert.equal(tx.apiKey, 'gsk_test123456789012345678');
  assert.equal(tx.filePath, 'C:\\Users\\Admin\\.voxa\\hold.wav');
  assert.equal(tx.language, 'en');

  const chatCmd =
    'curl -s -S -X POST https://api.groq.com/openai/v1/chat/completions -H "Authorization: Bearer gsk_test123456789012345678" -H "Content-Type: application/json" --data-binary "@C:\\Users\\Admin\\.voxa\\chat.json"';
  const ch = bilingual.parseGroqChatCmd(chatCmd);
  assert.equal(ch.apiKey, 'gsk_test123456789012345678');
  assert.equal(ch.bodyPath, 'C:\\Users\\Admin\\.voxa\\chat.json');
});

test('bilingual: buildWhisperPlan uses whisper-large-v3 + auto + dict-only prompt for ar-en', () => {
  const planWithDict = bilingual.buildWhisperPlan({ lang: 'ar-en' }, [{ from: 'v', to: 'Voxa' }], {});
  assert.equal(planWithDict.model, 'whisper-large-v3');
  assert.equal(planWithDict.language, null);
  assert.equal(planWithDict.fallbackLanguage, null);
  assert.equal(planWithDict.prompt, 'Voxa');
  assert.equal(planWithDict.seedPrompt, '');
  assert.equal(bilingual.hasArabic(planWithDict.prompt), false);

  const planEmpty = bilingual.buildWhisperPlan({ lang: 'ar-en' }, [], {});
  assert.equal(planEmpty.model, 'whisper-large-v3');
  assert.equal(planEmpty.language, null);
  assert.equal(planEmpty.prompt, '');
  assert.equal(planEmpty.seedPrompt, '');

  const planArOnly = bilingual.buildWhisperPlan({ lang: 'ar' }, [{ from: 'v', to: 'Voxa' }], {});
  assert.equal(planArOnly.model, 'whisper-large-v3');
  assert.equal(planArOnly.language, 'ar');
  assert.match(planArOnly.prompt, /Voxa/);
  assert.equal(bilingual.hasArabic(planArOnly.prompt), true);
});

test('bilingual: ar-en pure English fast path makes only 1 Groq call with no seed prompt', async () => {
  const calls = [];
  const out = await bilingual.executeGroqTranscription({
    parsed: { apiKey: 'gsk_dummy', filePath: 'english.wav' },
    cfg: { lang: 'ar-en' },
    dict: [],
    fetchImpl: async (_url, init) => {
      calls.push({
        model: init.body.get('model'),
        lang: init.body.get('language'),
        prompt: init.body.get('prompt'),
      });
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            text: 'Check the logs and restart the service.',
            language: 'English',
            segments: [{ start: 0, end: 2.1, avg_logprob: -0.14, no_speech_prob: 0.02, compression_ratio: 1.1 }],
          }),
      };
    },
    fsImpl: { readFile: async () => Buffer.from('RIFF0000WAVE') },
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, 'whisper-large-v3');
  assert.equal(calls[0].lang, null);
  assert.equal(calls[0].prompt, null);
  assert.equal(out.code, 0);
  assert.equal(out.stdout, 'Check the logs and restart the service.');
});

test('bilingual: ar-en recovers English when Pass 1 misdetects English as Arabic with a Latin acronym', async () => {
  const calls = [];
  const out = await bilingual.executeGroqTranscription({
    parsed: { apiKey: 'gsk_dummy', filePath: 'en-as-ar.wav' },
    cfg: { lang: 'ar-en' },
    dict: [],
    fetchImpl: async (_url, init) => {
      const model = init.body.get('model');
      const lang = init.body.get('language');
      const prompt = init.body.get('prompt');
      calls.push({ model, lang, prompt });

      if (model === 'whisper-large-v3' && !lang) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              text: 'افتح تطبيق AGI على Home.Home الآن',
              language: 'Arabic',
              segments: [{ start: 0, end: 2.5, avg_logprob: -0.48, no_speech_prob: 0.04, compression_ratio: 1.2 }],
            }),
        };
      }
      if (model === 'whisper-large-v3' && lang === 'en') {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              text: 'Open the AGI app on home.home now.',
              language: 'English',
              segments: [{ start: 0, end: 2.5, avg_logprob: -0.16, no_speech_prob: 0.02, compression_ratio: 1.05 }],
            }),
        };
      }
      if (model === 'whisper-large-v3-turbo' && !lang) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              text: 'Open the AGI app on home.home now.',
              language: 'English',
              segments: [{ start: 0, end: 2.5, avg_logprob: -0.19, no_speech_prob: 0.03, compression_ratio: 1.05 }],
            }),
        };
      }
      throw new Error(`Unexpected call: ${model} ${lang}`);
    },
    fsImpl: { readFile: async () => Buffer.from('RIFF0000WAVE') },
  });

  assert.equal(calls.length, 3);
  assert.equal(calls[2].prompt, null);
  assert.equal(out.code, 0);
  assert.equal(out.stdout, 'Open the AGI app on home.home now.');
});

test('bilingual: subtitle-credit hallucination picks English on English audio and strips tail on real Arabic', async () => {
  // Case 1: English audio mistranslated into Arabic subtitle credit -> recover English.
  const enOut = await bilingual.executeGroqTranscription({
    parsed: { apiKey: 'gsk_dummy', filePath: 'sub-halluc.wav' },
    cfg: { lang: 'ar-en' },
    dict: [],
    fetchImpl: async (_url, init) => {
      const model = init.body.get('model');
      const lang = init.body.get('language');
      if (model === 'whisper-large-v3' && !lang) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              text: 'هذا اختبار بسيط. ترجمة نانسي قنقر',
              language: 'Arabic',
              segments: [{ start: 0, end: 2.0, avg_logprob: -0.35, no_speech_prob: 0.04, compression_ratio: 1.1 }],
            }),
        };
      }
      if (model === 'whisper-large-v3' && lang === 'en') {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              text: 'This is a simple test.',
              language: 'English',
              segments: [{ start: 0, end: 2.0, avg_logprob: -0.32, no_speech_prob: 0.03, compression_ratio: 1.0 }],
            }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            text: 'This is a simple test.',
            language: 'English',
            segments: [{ start: 0, end: 2.0, avg_logprob: -0.31, no_speech_prob: 0.03, compression_ratio: 1.0 }],
          }),
      };
    },
    fsImpl: { readFile: async () => Buffer.from('RIFF0000WAVE') },
  });
  assert.equal(enOut.stdout, 'This is a simple test.');

  // Case 2: Genuine Arabic speech with trailing credit -> keeps Arabic and strips tail.
  const arOut = await bilingual.executeGroqTranscription({
    parsed: { apiKey: 'gsk_dummy', filePath: 'ar-credit.wav' },
    cfg: { lang: 'ar-en' },
    dict: [],
    fetchImpl: async (_url, init) => {
      const model = init.body.get('model');
      const lang = init.body.get('language');
      if (model === 'whisper-large-v3' && !lang) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              text: 'أريد مراجعة التقرير اليوم مع الفريق. ترجمة نانسي قنقر.',
              language: 'Arabic',
              segments: [{ start: 0, end: 3.0, avg_logprob: -0.18, no_speech_prob: 0.02, compression_ratio: 1.1 }],
            }),
        };
      }
      if (model === 'whisper-large-v3' && lang === 'en') {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              text: 'I want to review the report today.',
              language: 'English',
              segments: [{ start: 0, end: 3.0, avg_logprob: -0.78, no_speech_prob: 0.04, compression_ratio: 1.1 }],
            }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            text: 'أريد مراجعة التقرير اليوم مع الفريق.',
            language: 'Arabic',
            segments: [{ start: 0, end: 3.0, avg_logprob: -0.20, no_speech_prob: 0.02, compression_ratio: 1.1 }],
          }),
      };
    },
    fsImpl: { readFile: async () => Buffer.from('RIFF0000WAVE') },
  });
  assert.equal(arOut.stdout, 'أريد مراجعة التقرير اليوم مع الفريق.');

  // Short legitimate phrases are never erased.
  assert.equal(bilingual.stripSubtitleCreditTail('اليوم عندنا ترجمة نانسي قنقر'), 'اليوم عندنا ترجمة نانسي قنقر');
  assert.equal(bilingual.stripSubtitleCreditTail('أريد ترجمة هذا النص اليوم'), 'أريد ترجمة هذا النص اليوم');
  assert.equal(bilingual.hasArabicSubtitleHallucination('أريد ترجمة هذا النص'), false);
  assert.equal(bilingual.hasArabicSubtitleHallucination('شكراً للمشاهدة'), true);
  assert.equal(bilingual.hasArabicSubtitleHallucination('اشتركوا في القناة'), true);
});

test('bilingual: real pure Arabic and real mixed Arabic+English stay intact in ar-en mode', async () => {
  const pureAr = await bilingual.executeGroqTranscription({
    parsed: { apiKey: 'gsk_dummy', filePath: 'pure-ar.wav' },
    cfg: { lang: 'ar-en' },
    dict: [],
    fetchImpl: async (_url, init) => {
      const model = init.body.get('model');
      const lang = init.body.get('language');
      if (model === 'whisper-large-v3' && !lang) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              text: 'أرسل التقرير للفريق قبل نهاية اليوم',
              language: 'Arabic',
              segments: [{ avg_logprob: -0.18, no_speech_prob: 0.02, compression_ratio: 1.1 }],
            }),
        };
      }
      if (lang === 'en') {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              text: 'Send the report to the team today',
              language: 'English',
              segments: [{ avg_logprob: -0.72, no_speech_prob: 0.04, compression_ratio: 1.1 }],
            }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            text: 'أرسل التقرير للفريق قبل نهاية اليوم',
            language: 'Arabic',
            segments: [{ avg_logprob: -0.20, no_speech_prob: 0.02, compression_ratio: 1.1 }],
          }),
      };
    },
    fsImpl: { readFile: async () => Buffer.from('RIFF0000WAVE') },
  });
  assert.equal(pureAr.stdout, 'أرسل التقرير للفريق قبل نهاية اليوم');

  const mixed = await bilingual.executeGroqTranscription({
    parsed: { apiKey: 'gsk_dummy', filePath: 'mixed.wav' },
    cfg: { lang: 'ar-en' },
    dict: [],
    fetchImpl: async (_url, init) => {
      const model = init.body.get('model');
      const lang = init.body.get('language');
      if (model === 'whisper-large-v3' && !lang) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              text: 'افتح GitHub وبعدها أرسل التقرير',
              language: 'Arabic',
              segments: [{ avg_logprob: -0.22, no_speech_prob: 0.02, compression_ratio: 1.1 }],
            }),
        };
      }
      if (lang === 'en') {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              text: 'Open GitHub and then send the report',
              language: 'English',
              segments: [{ avg_logprob: -0.58, no_speech_prob: 0.04, compression_ratio: 1.1 }],
            }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            text: 'افتح GitHub وبعدها أرسل التقرير',
            language: 'Arabic',
            segments: [{ avg_logprob: -0.25, no_speech_prob: 0.03, compression_ratio: 1.1 }],
          }),
      };
    },
    fsImpl: { readFile: async () => Buffer.from('RIFF0000WAVE') },
  });
  assert.equal(mixed.stdout, 'افتح GitHub وبعدها أرسل التقرير');
});

test('bilingual: executeGroqTranscription runs en, ar, and turbo in parallel when ar-en misdetects a 3rd language', async () => {
  // Arabic audio misdetected as Urdu -> picks ar.
  const callsAr = [];
  const outAr = await bilingual.executeGroqTranscription({
    parsed: { apiKey: 'gsk_dummy', filePath: 'fake-ar.wav' },
    cfg: { lang: 'ar-en' },
    dict: [{ from: 'فوقسر', to: 'Voxa' }],
    fetchImpl: async (_url, init) => {
      const model = init.body.get('model');
      const lang = init.body.get('language');
      callsAr.push({ model, lang });
      if (model === 'whisper-large-v3' && !lang) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ text: 'garbled', language: 'Urdu', segments: [] }),
        };
      }
      if (lang === 'en') {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              text: 'I want to fix shortcut in Voxa',
              language: 'English',
              segments: [{ avg_logprob: -0.71, no_speech_prob: 0.05 }],
            }),
        };
      }
      if (lang === 'ar') {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              text: 'أريد إصلاح shortcut في فوقسر',
              language: 'Arabic',
              segments: [{ avg_logprob: -0.17, no_speech_prob: 0.05 }],
            }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            text: 'أريد إصلاح shortcut في فوقسر',
            language: 'Arabic',
            segments: [{ avg_logprob: -0.20, no_speech_prob: 0.04 }],
          }),
      };
    },
    fsImpl: { readFile: async () => Buffer.from('RIFF0000WAVE') },
  });

  assert.equal(callsAr.length, 4);
  assert.deepEqual(
    callsAr.slice(1).map((c) => `${c.model}:${c.lang || 'auto'}`).sort(),
    ['whisper-large-v3-turbo:auto', 'whisper-large-v3:ar', 'whisper-large-v3:en']
  );
  assert.equal(outAr.code, 0);
  assert.equal(outAr.stdout, 'أريد إصلاح shortcut في Voxa');

  // English audio misdetected as Welsh -> picks en!
  const outEn = await bilingual.executeGroqTranscription({
    parsed: { apiKey: 'gsk_dummy', filePath: 'fake-en.wav' },
    cfg: { lang: 'ar-en' },
    dict: [],
    fetchImpl: async (_url, init) => {
      const model = init.body.get('model');
      const lang = init.body.get('language');
      if (model === 'whisper-large-v3' && !lang) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ text: 'Welsh noise', language: 'Welsh', segments: [{ avg_logprob: -0.8 }] }),
        };
      }
      if (lang === 'en') {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              text: 'Restart the Ryzen server right now.',
              language: 'English',
              segments: [{ avg_logprob: -0.15, no_speech_prob: 0.02 }],
            }),
        };
      }
      if (lang === 'ar') {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              text: 'أعد تشغيل الخادم الآن',
              language: 'Arabic',
              segments: [{ avg_logprob: -0.59, no_speech_prob: 0.05 }],
            }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            text: 'Restart the Ryzen server right now.',
            language: 'English',
            segments: [{ avg_logprob: -0.19, no_speech_prob: 0.02 }],
          }),
      };
    },
    fsImpl: { readFile: async () => Buffer.from('RIFF0000WAVE') },
  });
  assert.equal(outEn.stdout, 'Restart the Ryzen server right now.');
});

test('bilingual: 3rd-language misdetection with Urdu/Persian script triggers retry even with Latin words', async () => {
  const calls = [];
  const out = await bilingual.executeGroqTranscription({
    parsed: { apiKey: 'gsk_dummy', filePath: 'urdu-latin.wav' },
    cfg: { lang: 'ar-en' },
    dict: [],
    fetchImpl: async (_url, init) => {
      const model = init.body.get('model');
      const lang = init.body.get('language');
      calls.push(`${model}:${lang || 'auto'}`);
      if (model === 'whisper-large-v3' && !lang) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              text: 'یہ API چیک کریں',
              language: 'Urdu',
              segments: [{ avg_logprob: -0.25, no_speech_prob: 0.03 }],
            }),
        };
      }
      if (lang === 'en') {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              text: 'Check this API now.',
              language: 'English',
              segments: [{ avg_logprob: -0.14, no_speech_prob: 0.02 }],
            }),
        };
      }
      if (lang === 'ar') {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              text: 'تحقق من هذا API',
              language: 'Arabic',
              segments: [{ avg_logprob: -0.45, no_speech_prob: 0.03 }],
            }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            text: 'Check this API now.',
            language: 'English',
            segments: [{ avg_logprob: -0.16, no_speech_prob: 0.02 }],
          }),
      };
    },
    fsImpl: { readFile: async () => Buffer.from('RIFF0000WAVE') },
  });

  assert.equal(calls.length, 4);
  assert.equal(out.stdout, 'Check this API now.');
});

test('bilingual: verification failure degrades gracefully to Pass 1 without crashing', async () => {
  const out = await bilingual.executeGroqTranscription({
    parsed: { apiKey: 'gsk_dummy', filePath: 'net-err.wav' },
    cfg: { lang: 'ar-en' },
    dict: [],
    fetchImpl: async (_url, init) => {
      const model = init.body.get('model');
      const lang = init.body.get('language');
      if (model === 'whisper-large-v3' && !lang) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              text: 'مرحبا بالعالم',
              language: 'Arabic',
              segments: [{ avg_logprob: -0.20, no_speech_prob: 0.02 }],
            }),
        };
      }
      if (lang === 'en') {
        throw new Error('connection reset');
      }
      return { ok: false, status: 503, text: async () => 'service unavailable' };
    },
    fsImpl: { readFile: async () => Buffer.from('RIFF0000WAVE') },
  });
  assert.equal(out.code, 0);
  assert.equal(out.stdout, 'مرحبا بالعالم');
});

test('bilingual: silence hallucination is dropped only at high no_speech_prob', async () => {
  assert.equal(
    bilingual.isLikelySilenceHallucination('Thank you for watching!', [{ no_speech_prob: 0.92 }]),
    true
  );
  assert.equal(
    bilingual.isLikelySilenceHallucination('شكراً للمشاهدة', [{ no_speech_prob: 0.80 }]),
    true
  );
  assert.equal(
    bilingual.isLikelySilenceHallucination('Thank you for watching!', [{ no_speech_prob: 0.05 }]),
    false
  );
  assert.equal(bilingual.isLikelySilenceHallucination('You', [{ no_speech_prob: 0.70 }]), true);
  assert.equal(bilingual.isLikelySilenceHallucination('You', []), false);

  const silentOut = await bilingual.executeGroqTranscription({
    parsed: { apiKey: 'gsk_dummy', filePath: 'silent.wav' },
    cfg: { lang: 'ar-en' },
    dict: [],
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          text: 'Thank you for watching!',
          language: 'English',
          segments: [{ no_speech_prob: 0.92 }],
        }),
    }),
    fsImpl: { readFile: async () => Buffer.from('RIFF0000WAVE') },
  });
  assert.equal(silentOut.stdout, '');

  const realOut = await bilingual.executeGroqTranscription({
    parsed: { apiKey: 'gsk_dummy', filePath: 'real.wav' },
    cfg: { lang: 'ar-en' },
    dict: [],
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          text: 'Thank you for watching!',
          language: 'English',
          segments: [{ no_speech_prob: 0.05 }],
        }),
    }),
    fsImpl: { readFile: async () => Buffer.from('RIFF0000WAVE') },
  });
  assert.equal(realOut.stdout, 'Thank you for watching!');
});

test('bilingual: computeSpeechMetrics handles weighting, silent filtering, and allSilent', () => {
  const weighted = bilingual.computeSpeechMetrics([
    { start: 0, end: 1, avg_logprob: -0.6, no_speech_prob: 0.1, compression_ratio: 1.2 },
    { start: 1, end: 4, avg_logprob: -0.2, no_speech_prob: 0.05, compression_ratio: 1.5 },
    { start: 4, end: 6, avg_logprob: -2.0, no_speech_prob: 0.95, compression_ratio: 5.0 },
  ]);
  assert.equal(weighted.allSilent, false);
  assert.ok(Math.abs(weighted.avgLogprob - -0.3) < 1e-9);
  assert.equal(weighted.maxCompressionRatio, 1.5);
  assert.equal(weighted.minNoSpeechProb, 0.05);

  const uniform = bilingual.computeSpeechMetrics([
    { avg_logprob: -0.2, no_speech_prob: 0.1 },
    { avg_logprob: -0.6, no_speech_prob: 0.2 },
  ]);
  assert.ok(Math.abs(uniform.avgLogprob - -0.4) < 1e-9);

  const silent = bilingual.computeSpeechMetrics([{ avg_logprob: -1.5, no_speech_prob: 0.91 }]);
  assert.equal(silent.allSilent, true);
  assert.equal(silent.avgLogprob, null);
});

test('bilingual: chooseBilingualCandidate covers acoustic, turbo, loop, and fallback rules', () => {
  const noTurbo = bilingual.chooseBilingualCandidate({
    arCandidate: { ok: true, text: 'عربي', segments: [{ avg_logprob: -0.50 }] },
    enCandidate: { ok: true, text: 'English', segments: [{ avg_logprob: -0.34 }] },
    turboVote: { ok: false },
  });
  assert.equal(noTurbo.winner, 'en');
  assert.equal(noTurbo.reason, 'en_acoustic_win');

  const noTurboWeak = bilingual.chooseBilingualCandidate({
    arCandidate: { ok: true, text: 'عربي', segments: [{ avg_logprob: -0.50 }] },
    enCandidate: { ok: true, text: 'English', segments: [{ avg_logprob: -0.37 }] },
    turboVote: { ok: false },
  });
  assert.equal(noTurboWeak.winner, 'ar');
  assert.equal(noTurboWeak.reason, 'keep_ar');

  const turboConfirmed = bilingual.chooseBilingualCandidate({
    arCandidate: { ok: true, text: 'عربي', segments: [{ avg_logprob: -0.25 }] },
    enCandidate: { ok: true, text: 'English sentence', segments: [{ avg_logprob: -0.31 }] },
    turboVote: { ok: true, language: 'English', text: 'English sentence', segments: [{ avg_logprob: -0.20 }] },
  });
  assert.equal(turboConfirmed.winner, 'en');
  assert.equal(turboConfirmed.reason, 'turbo_en_confirmed');

  const arLoop = bilingual.chooseBilingualCandidate({
    arCandidate: { ok: true, text: 'عربي مكرر', segments: [{ avg_logprob: -0.30, compression_ratio: 2.8 }] },
    enCandidate: { ok: true, text: 'Normal English', segments: [{ avg_logprob: -0.32, compression_ratio: 1.1 }] },
    turboVote: { ok: true, language: 'Arabic', text: 'عربي', segments: [] },
  });
  assert.equal(arLoop.winner, 'en');
  assert.equal(arLoop.reason, 'ar_compression_loop');

  const strongOverride = bilingual.chooseBilingualCandidate({
    arCandidate: { ok: true, text: 'عربي', segments: [{ avg_logprob: -0.60 }] },
    enCandidate: { ok: true, text: 'Clear English', segments: [{ avg_logprob: -0.15 }] },
    turboVote: { ok: true, language: 'Arabic', text: 'عربي', segments: [] },
  });
  assert.equal(strongOverride.winner, 'en');
  assert.equal(strongOverride.reason, 'en_strong_acoustic_override');
});

test('bilingual: executeGroqTranscription writes compact privacy-safe JSONL diag log and trims to 200 lines', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'voxa-diag-test-'));
  const diagPath = path.join(tmpDir, 'bilingual-diag.log');
  try {
    const seedLines = Array.from({ length: 205 }, (_, i) => JSON.stringify({ n: i }));
    fs.writeFileSync(diagPath, `${seedLines.join('\n')}\n`, 'utf8');

    const secretKey = 'gsk_super_secret_should_never_be_logged';
    const longText = 'This is a long English dictation transcript that should be truncated cleanly inside the diagnostic preview field.';
    await bilingual.executeGroqTranscription({
      parsed: { apiKey: secretKey, filePath: 'C:\\private\\user\\recording.wav' },
      cfg: { lang: 'ar-en' },
      dict: [],
      diagLogPath: diagPath,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            text: longText,
            language: 'English',
            segments: [{ avg_logprob: -0.12, no_speech_prob: 0.01, compression_ratio: 1.05 }],
          }),
      }),
      fsImpl: { readFile: async () => Buffer.from('RIFF0000WAVE') },
    });

    const lines = fs.readFileSync(diagPath, 'utf8').trim().split(/\r?\n/);
    assert.equal(lines.length, 200);
    const lastRaw = lines.at(-1);
    assert.equal(lastRaw.includes(secretKey), false);
    assert.equal(lastRaw.includes('recording.wav'), false);
    const entry = JSON.parse(lastRaw);
    assert.equal(entry.langSetting, 'ar-en');
    assert.equal(entry.winner, 'en');
    assert.equal(entry.reason, 'pass1_en_fast_path');
    assert.equal(entry.verify.ran, false);
    assert.ok(entry.pass1.preview.length <= 40);
    assert.equal(entry.pass1.avgLogprob, -0.12);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('bilingual: executeGroqTranscription retries without prompt on prompt hallucination in ar mode', async () => {
  const prompts = [];
  const fakeFetch = async (_url, init) => {
    const p = init.body.get('prompt') || '';
    prompts.push(p);
    if (p) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            text: bilingual.BILINGUAL_WHISPER_SEED,
            language: 'Arabic',
            segments: [{ no_speech_prob: 0.92 }],
          }),
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ text: '', language: 'Arabic', segments: [] }),
    };
  };

  const out = await bilingual.executeGroqTranscription({
    parsed: { apiKey: 'gsk_dummy', filePath: 'silent.wav' },
    cfg: { lang: 'ar' },
    dict: [],
    fetchImpl: fakeFetch,
    fsImpl: { readFile: async () => Buffer.from('RIFF0000WAVE') },
  });

  assert.equal(prompts.length, 2);
  assert.notEqual(prompts[0], '');
  assert.equal(prompts[1], '');
  assert.equal(out.stdout, '');
});

test('dictation language: classifies whole sentences and preserves minority-script words', () => {
  const cases = [
    ['أرسل التقرير إذا انتهيت من مراجعة API اليوم.', 'mixed'],
    ['I can review the latest build بعدين if the tests finish.', 'mixed'],
    ['راجع ملف index.html وصلح الـ bug.', 'mixed'],
    ['مرحبا. Please send the full report tomorrow.', 'mixed'],
    ['راجع الملف المرفق. Send it to the team.', 'mixed'],
    ['Send it to the team. راجع الملف المرفق.', 'mixed'],
    ['Open https://example.com/docs at 2.5x. راجع آخر صفحة؟', 'mixed'],
    ['Please send the report by ٣٠ March، thanks.', 'latin'],
    ['متى تقدر ترسل التقرير رقم ٢٣؟', 'arabic'],
    ['راجع الملف [[NL]] أرسل التقرير', 'arabic'],
    ['راجع الملف [[NP]] Send the report', 'mixed'],
    ['GitHub', 'ambiguous'],
    ['تم', 'ambiguous'],
    ['index.html', 'ambiguous'],
    ['٣٠، ٤٢؟', 'ambiguous'],
    ['...', 'ambiguous'],
    ['راجع الملف 日本語', 'ambiguous'],
  ];

  for (const [text, expected] of cases) {
    assert.equal(classifyDictation(text).kind, expected, text);
  }
  const sentences = classifyDictation('راجع الملف؟ Update the team. بعدها push the commit.');
  assert.deepEqual(sentences.sentences.map((sentence) => sentence.kind), ['arabic', 'latin', 'mixed']);
  assert.equal(bilingual.hasArabic('Version ٣، ready؟'), false);
});

function dictationPayload(text) {
  return {
    model: 'openai/gpt-oss-20b',
    messages: [{
      role: 'user',
      content: `Turn this dictated text into a prompt.\nSpell these terms exactly: (none).\nDictated text:\n"""${text}"""`,
    }],
  };
}

function mockChatReply(content) {
  return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content } }] }) };
}

async function runChat(text, fetchImpl, cfg = { lang: 'ar-en' }, dict = []) {
  const result = await bilingual.executeGroqChat({
    parsed: { apiKey: 'gsk_dummy', bodyPath: 'fake-chat.json' },
    cfg,
    dict,
    fetchImpl,
    fsImpl: { readFile: async () => JSON.stringify(dictationPayload(text)) },
  });
  assert.equal(result.code, 0);
  return JSON.parse(result.stdout).choices[0].message.content;
}

test('bilingual: augmentChatPayload injects system rule for ar-en dictation but skips Command Mode', () => {
  const input = dictationPayload('افتح ملف index.html وصلح الـ bug');
  const aug = bilingual.augmentChatPayload(input, { lang: 'ar-en' }, [
    { from: 'فوقسر', to: 'Voxa' },
  ]);
  assert.equal(aug.messages.length, 2);
  assert.equal(aug.messages[0].role, 'system');
  assert.match(aug.messages[0].content, /NEVER translate Arabic into English/);
  assert.match(aug.messages[1].content, /Spell these terms exactly: Voxa\./);
  assert.match(aug.messages[1].content, /Keep every word in its original script and order/);
  assert.equal(bilingual.augmentChatPayload(input, { lang: 'auto' }).messages.length, 2);
  assert.equal(bilingual.augmentChatPayload(input, { lang: 'ar-en', mode: 'custom' }), input);
  assert.equal(bilingual.augmentChatPayload(input, { lang: 'ar-en', mode: 'raw' }), input);
  assert.equal(bilingual.augmentChatPayload(input, { lang: 'ar-en', aiClean: false }), input);
  assert.equal(bilingual.augmentChatPayload(input, { lang: 'en' }), input);

  const cmdPayload = {
    model: 'openai/gpt-oss-120b',
    messages: [
      {
        role: 'user',
        content:
          'You are a writing assistant inside a dictation app. Apply this spoken instruction...\nInstruction: translate to French',
      },
    ],
  };
  const untouched = bilingual.augmentChatPayload(cmdPayload, { lang: 'ar-en' }, []);
  assert.deepEqual(untouched, cmdPayload);
});

test('bilingual: valid formatting survives in either language order', async () => {
  const pairs = [
    ['راجع ملف index.html وبعدها أرسل التقرير', '- راجع ملف index.html، وبعدها أرسل التقرير.'],
    ['please update the API اليوم after lunch', 'Please update the API اليوم after lunch.'],
    ['أرسل آخر تحديث [[NL]] check the logs بعدين', 'أرسل آخر تحديث. [[NL]] Check the logs بعدين.'],
    ['راجع أول ملف Then check status', '1. راجع أول ملف.\n2. Then check status.'],
  ];

  for (const [source, polished] of pairs) {
    assert.equal(await runChat(source, async () => mockChatReply(polished)), polished);
  }
});

test('bilingual: cleanup falls back if a word or sentence switches script, moves, or disappears', async () => {
  const pairs = [
    ['أرسل التقرير إذا انتهيت من مراجعة API اليوم', 'أرسل التقرير إذا انتهيت من مراجعة واجهة البرمجة اليوم.'],
    ['Please restart the service بعدين and check the logs', 'Please restart the service later and check the logs.'],
    ['Fix the log parser. بعدها راجع الملف المرفق.', 'Fix the log parser. Then review the attachment.'],
    ['راجع ملف index.html وبعدها check the logs', 'راجع الملف وبعدها check the logs.'],
    ['راجع التقرير API وبعدها أرسل API', 'راجع التقرير وبعدها أرسل API.'],
    ['Please send the file بعدين', 'بعدين please send the file.'],
    ['راجع التقرير [[NP]] Then update the team', 'راجع التقرير. Then update the team.'],
    ['صلح C++ في الملف src/Main.cpp', 'صلح C في الملف src/main.cpp.'],
  ];

  for (const [source, converted] of pairs) {
    assert.equal(await runChat(source, async () => mockChatReply(converted)), source);
  }
});

test('bilingual: ambiguous dictation bypasses chat and keeps the transcript', async () => {
  for (const text of ['٣٠، ٤٢؟', 'GitHub', 'تم', 'راجع الملف 日本語']) {
    let called = false;
    const actual = await runChat(text, async () => {
      called = true;
      return mockChatReply('translated');
    });
    assert.equal(actual, text);
    assert.equal(called, false);
  }
});

test('bilingual: pure text retains normal cleanup and deliberate Custom translation runs', async () => {
  const pureArabic = 'أريد إرسال المطلوب إلى الفريق غدا';
  const pureLatin = 'Please send the the report tomorrow';
  const polishedArabic = 'أرسل المطلوب إلى الفريق غدًا.';
  const polishedLatin = 'Please send the report tomorrow.';
  assert.equal(await runChat(pureArabic, async () => mockChatReply(polishedArabic)), polishedArabic);
  assert.equal(await runChat(pureLatin, async () => mockChatReply(polishedLatin)), polishedLatin);
  assert.equal(await runChat(pureArabic, async () => mockChatReply('Please send it to the team tomorrow.')), pureArabic);
  assert.equal(await runChat(pureLatin, async () => mockChatReply('أرسل التقرير غدًا.')), pureLatin);

  const result = await runChat(pureArabic, async (_url, init) => {
    assert.deepEqual(JSON.parse(init.body), dictationPayload(pureArabic));
    return mockChatReply('Please send it to the team tomorrow.');
  }, { lang: 'ar-en', mode: 'custom' });
  assert.equal(result, 'Please send it to the team tomorrow.');
});

test('bilingual: unavailable or malformed cleanup returns the mixed transcript', async () => {
  const mixed = 'Restart the service وبعدها راجع السجل';
  assert.equal(await runChat(mixed, async () => ({ ok: false, status: 429, text: async () => '{}' })), mixed);
  assert.equal(await runChat(mixed, async () => ({ ok: true, text: async () => 'invalid JSON' })), mixed);
  assert.equal(await runChat(mixed, async () => { throw new Error('network unavailable'); }), mixed);
});

test('bilingual: the Whisper-to-cleanup path keeps both scripts despite provider language and translation', async () => {
  const dict = [{ from: 'فوكسا', to: 'Voxa' }];
  const calls = [];
  const parsed = bilingual.parseGroqTranscriptionCmd(
    'curl -X POST https://api.groq.com/openai/v1/audio/transcriptions -H "Authorization: Bearer gsk_dummy" -F "language=ar-en" -F "file=@fake.wav"'
  );
  const recognition = await bilingual.executeGroqTranscription({
    parsed,
    cfg: { lang: 'ar-en' },
    dict,
    fetchImpl: async (_url, init) => {
      calls.push(init.body.get('language'));
      return {
        ok: true,
        text: async () => JSON.stringify({
          text: 'Check the logs وبعدها افتح فوكسا إذا خلصت',
          language: 'Urdu',
          segments: [{ no_speech_prob: 0.04 }],
        }),
      };
    },
    fsImpl: { readFile: async () => Buffer.from('RIFF0000WAVE') },
  });
  const expected = 'Check the logs وبعدها افتح Voxa إذا خلصت';
  assert.deepEqual(calls, [null]);
  assert.equal(recognition.stdout, expected);
  const result = await runChat(recognition.stdout, async (_url, init) => {
    const sent = JSON.parse(init.body);
    assert.equal(bilingual.extractDictatedText(sent.messages.at(-1).content), expected);
    return mockChatReply('Check the logs, then open Voxa when you are done.');
  }, { lang: 'auto' }, dict);
  assert.equal(result, expected);
});

test('bilingual: a spoken mixed phrase from the prompt survives without an unprompted retry', async () => {
  const phrase = 'وبعدها restart the app.';
  const result = await bilingual.executeGroqTranscription({
    parsed: { apiKey: 'gsk_dummy', filePath: 'fake.wav' },
    cfg: { lang: 'ar-en' },
    fetchImpl: async (_url, init) => {
      const model = init.body.get('model');
      const lang = init.body.get('language');
      if (model === 'whisper-large-v3' && !lang) {
        return {
          ok: true,
          text: async () => JSON.stringify({
            text: phrase,
            language: 'English',
            segments: [{ avg_logprob: -0.18, no_speech_prob: 0.01 }],
          }),
        };
      }
      if (lang === 'en') {
        return {
          ok: true,
          text: async () => JSON.stringify({
            text: 'Then restart the app.',
            language: 'English',
            segments: [{ avg_logprob: -0.45, no_speech_prob: 0.02 }],
          }),
        };
      }
      return {
        ok: true,
        text: async () => JSON.stringify({
          text: phrase,
          language: 'Arabic',
          segments: [{ avg_logprob: -0.20, no_speech_prob: 0.01 }],
        }),
      };
    },
    fsImpl: { readFile: async () => Buffer.from('RIFF0000WAVE') },
  });
  assert.equal(result.stdout, phrase);
  const seed = bilingual.BILINGUAL_WHISPER_SEED;
  assert.equal(bilingual.isLikelyPromptHallucination(phrase, seed, [{ no_speech_prob: 0.96 }]), true);
  assert.equal(bilingual.isLikelyPromptHallucination(seed, seed, [{ no_speech_prob: 0.01 }]), true);
});

test('bilingual: one spoken hint word is kept without a silence retry', async () => {
  const prompts = [];
  const result = await bilingual.executeGroqTranscription({
    parsed: { apiKey: 'gsk_dummy', filePath: 'fake.wav' },
    cfg: { lang: 'ar-en' },
    fetchImpl: async (_url, init) => {
      prompts.push(init.body.get('prompt'));
      return {
        ok: true,
        text: async () => JSON.stringify({
          text: 'shortcut',
          language: 'English',
          segments: [{ no_speech_prob: 0.03 }],
        }),
      };
    },
    fsImpl: { readFile: async () => Buffer.from('RIFF0000WAVE') },
  });
  assert.equal(result.stdout, 'shortcut');
  assert.deepEqual(prompts, [null]);
});

test('renderer-patch: builds valid JS containing ar-en option and elevation flag', () => {
  const script = buildRendererPatchScript({ elevated: true, savedLang: 'ar-en' });
  assert.match(script, /"ar-en"/);
  assert.match(script, /"elevated":true/);
  // Ensure syntactically valid JS.
  new Function(script);
});

test('bilingual: subtitle-credit checks avoid normal Arabic false positives and strip period-bounded credits', () => {
  const legit = [
    'أريد منك تدقيق الكود',
    'أحتاج ترجمة سريعة للتقرير',
    'راجع ترجمة الموقع',
    'ترجمة Google غير دقيقة',
    'أريد ترجمة هذا النص اليوم',
  ];
  for (const s of legit) {
    assert.equal(bilingual.hasArabicSubtitleHallucination(s), false, `false positive: ${s}`);
    assert.equal(bilingual.stripSubtitleCreditTail(s), s, `truncated: ${s}`);
  }

  assert.equal(bilingual.hasArabicSubtitleHallucination('ترجمة محمد علي'), true);
  assert.equal(bilingual.stripSubtitleCreditTail('ترجمة محمد علي'), 'ترجمة محمد علي');
  assert.equal(bilingual.hasArabicSubtitleHallucination('ترجمة وتدقيق'), true);
  assert.equal(bilingual.hasArabicSubtitleHallucination('ترجمة: أحمد علي'), true);
  assert.equal(bilingual.hasArabicSubtitleHallucination('ترجمة - أحمد علي'), true);

  assert.equal(
    bilingual.hasArabicSubtitleHallucination('وصلتني رسالة من الهاتف. ترجمة نانسي قنقر'),
    true
  );
  assert.equal(
    bilingual.stripSubtitleCreditTail('وصلتني رسالة من الهاتف. ترجمة نانسي قنقر'),
    'وصلتني رسالة من الهاتف.'
  );
  assert.equal(
    bilingual.hasArabicSubtitleHallucination('وصلتني رسالة من الهاتف.ترجمة نانسي قنقر'),
    true
  );
  assert.equal(
    bilingual.stripSubtitleCreditTail('وصلتني رسالة من الهاتف.ترجمة نانسي قنقر'),
    'وصلتني رسالة من الهاتف.'
  );
  assert.equal(
    bilingual.hasArabicSubtitleHallucination('تمت مراجعة التقرير اليوم.ترجمة محمد علي'),
    true
  );
  assert.equal(
    bilingual.stripSubtitleCreditTail('تمت مراجعة التقرير اليوم.ترجمة محمد علي'),
    'تمت مراجعة التقرير اليوم.'
  );
  assert.equal(
    bilingual.hasArabicSubtitleHallucination('راجع الملف. ترجمة: أحمد علي'),
    true
  );
  assert.equal(
    bilingual.stripSubtitleCreditTail('راجع الملف. ترجمة: أحمد علي'),
    'راجع الملف.'
  );
  assert.equal(
    bilingual.stripSubtitleCreditTail('اليوم عندنا ترجمة نانسي قنقر'),
    'اليوم عندنا ترجمة نانسي قنقر'
  );
});

test('bilingual: shared-encoder turboIsArabic does not block strong English acoustic wins (diff >= 0.18)', () => {
  const override = bilingual.chooseBilingualCandidate({
    arCandidate: { ok: true, text: 'لقد استخدمت الهاتف المتساوي للحاسوبات', segments: [{ avg_logprob: -0.45 }] },
    enCandidate: { ok: true, text: 'I already use the integrated graphics', segments: [{ avg_logprob: -0.25 }] },
    turboVote: { ok: true, language: 'Arabic', text: 'لقد استخدمت الهاتف', segments: [{ avg_logprob: -0.42 }] },
  });
  assert.equal(override.winner, 'en');
  assert.equal(override.reason, 'en_strong_acoustic_override');
  assert.equal(override.borderlineForCoherence, false);

  const borderline = bilingual.chooseBilingualCandidate({
    arCandidate: { ok: true, text: 'لقد استخدمت الهاتف المتساوي', segments: [{ avg_logprob: -0.36 }] },
    enCandidate: { ok: true, text: 'I use integrated graphics', segments: [{ avg_logprob: -0.30 }] },
    turboVote: { ok: true, language: 'Arabic', text: 'لقد استخدمت الهاتف', segments: [{ avg_logprob: -0.33 }] },
  });
  assert.equal(borderline.winner, 'ar');
  assert.equal(borderline.reason, 'keep_ar');
  assert.equal(borderline.borderlineForCoherence, true);

  const realArabic = bilingual.chooseBilingualCandidate({
    arCandidate: { ok: true, text: 'أرسل التقرير للفريق اليوم', segments: [{ avg_logprob: -0.20 }] },
    enCandidate: { ok: true, text: 'Send report to team', segments: [{ avg_logprob: -0.25 }] },
    turboVote: { ok: true, language: 'Arabic', text: 'أرسل التقرير للفريق اليوم', segments: [{ avg_logprob: -0.21 }] },
  });
  assert.equal(realArabic.winner, 'ar');
  assert.equal(realArabic.borderlineForCoherence, false);
});

test('bilingual: borderline coherence judge switches only on EN, logs verdict, and skips real Arabic', async () => {
  const arText = 'لقد استخدمت الهاتف المتساوي للحاسوبات الرايزن';
  const enText = 'I already use the integrated graphics card in my CPU Ryzen 7600';

  const runCase = async ({ arLogprob, enLogprob, chatHandler, arOverride = arText, enOverride = enText }) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'voxa-judge-test-'));
    const diagPath = path.join(tmpDir, 'bilingual-diag.log');
    let judgeCalls = 0;
    let lastJudgeBody = null;
    try {
      const out = await bilingual.executeGroqTranscription({
        parsed: { apiKey: 'gsk_dummy', filePath: 'borderline.wav' },
        cfg: { lang: 'ar-en' },
        dict: [],
        diagLogPath: diagPath,
        fetchImpl: async (url, init) => {
          if (String(url).includes('/chat/completions')) {
            judgeCalls += 1;
            lastJudgeBody = JSON.parse(init.body);
            return chatHandler();
          }
          const model = init.body.get('model');
          const lang = init.body.get('language');
          if (model === 'whisper-large-v3' && !lang) {
            return {
              ok: true,
              status: 200,
              text: async () =>
                JSON.stringify({
                  text: arOverride,
                  language: 'Arabic',
                  segments: [{ avg_logprob: arLogprob, no_speech_prob: 0.02, compression_ratio: 1.1 }],
                }),
            };
          }
          if (model === 'whisper-large-v3' && lang === 'en') {
            return {
              ok: true,
              status: 200,
              text: async () =>
                JSON.stringify({
                  text: enOverride,
                  language: 'English',
                  segments: [{ avg_logprob: enLogprob, no_speech_prob: 0.02, compression_ratio: 1.1 }],
                }),
            };
          }
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                text: arOverride,
                language: 'Arabic',
                segments: [{ avg_logprob: arLogprob, no_speech_prob: 0.02, compression_ratio: 1.1 }],
              }),
          };
        },
        fsImpl: { readFile: async () => Buffer.from('RIFF0000WAVE') },
      });
      const entry = JSON.parse(fs.readFileSync(diagPath, 'utf8').trim().split(/\r?\n/).at(-1));
      return { out, judgeCalls, lastJudgeBody, entry };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  };

  // Judge returns EN -> switches to English and records verify.coherenceJudge + reason.
  const enWin = await runCase({
    arLogprob: -0.36,
    enLogprob: -0.30,
    chatHandler: async () => mockChatReply('EN'),
  });
  assert.equal(enWin.judgeCalls, 1);
  assert.equal(enWin.lastJudgeBody.model, 'openai/gpt-oss-20b');
  assert.equal(enWin.lastJudgeBody.temperature, 0);
  assert.equal(enWin.lastJudgeBody.reasoning_effort, 'low');
  assert.equal(enWin.lastJudgeBody.max_completion_tokens, 160);
  assert.equal(enWin.out.stdout, enText);
  assert.equal(enWin.entry.winner, 'en');
  assert.equal(enWin.entry.reason, 'coherence_judge_en');
  assert.equal(enWin.entry.verify.coherenceJudge, 'EN');

  // Judge returns AR -> keeps Arabic.
  const arKeep = await runCase({
    arLogprob: -0.36,
    enLogprob: -0.30,
    chatHandler: async () => mockChatReply('AR'),
  });
  assert.equal(arKeep.judgeCalls, 1);
  assert.equal(arKeep.out.stdout, arText);
  assert.equal(arKeep.entry.winner, 'ar');
  assert.equal(arKeep.entry.verify.coherenceJudge, 'AR');

  // Judge fails / errors / returns unclear text -> safely keeps Arabic with null verdict.
  for (const chatHandler of [
    async () => { throw new Error('timeout'); },
    async () => ({ ok: false, status: 500, text: async () => 'err' }),
    async () => mockChatReply('ENGLISH'),
    async () => mockChatReply('EN/AR'),
  ]) {
    const fail = await runCase({ arLogprob: -0.36, enLogprob: -0.30, chatHandler });
    assert.equal(fail.judgeCalls, 1);
    assert.equal(fail.out.stdout, arText);
    assert.equal(fail.entry.verify.coherenceJudge, null);
  }

  // Real Arabic (logprobDiff < 0) -> NEVER calls judge.
  const realAr = await runCase({
    arLogprob: -0.20,
    enLogprob: -0.25,
    chatHandler: async () => mockChatReply('EN'),
  });
  assert.equal(realAr.judgeCalls, 0);
  assert.equal(realAr.out.stdout, arText);
  assert.equal(realAr.entry.verify.coherenceJudge, null);

  // Short texts (< 3 words) -> NEVER calls judge.
  const tooShort = await runCase({
    arLogprob: -0.36,
    enLogprob: -0.30,
    arOverride: 'مرحبا بك',
    enOverride: 'Hello there',
    chatHandler: async () => mockChatReply('EN'),
  });
  assert.equal(tooShort.judgeCalls, 0);
  assert.equal(tooShort.entry.verify.coherenceJudge, null);
});

test('bilingual: Case B does not short-circuit when Arabic text has only 1 Latin acronym', async () => {
  assert.deepEqual(bilingual.countScriptWords('لم تجد أيضاً زر التفجير تحديث لـ AGI'), {
    arabicWords: 7,
    latinWords: 1,
  });
  assert.deepEqual(bilingual.countScriptWords('Check the logs وبعدها افتح فوكسا'), {
    arabicWords: 3,
    latinWords: 3,
  });

  const calls = [];
  const out = await bilingual.executeGroqTranscription({
    parsed: { apiKey: 'gsk_dummy', filePath: 'third-lang-agi.wav' },
    cfg: { lang: 'ar-en' },
    dict: [],
    fetchImpl: async (_url, init) => {
      const model = init.body.get('model');
      const lang = init.body.get('language');
      calls.push(`${model}:${lang || 'auto'}`);
      if (model === 'whisper-large-v3' && !lang) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              text: 'لم تجد أيضاً زر التفجير تحديث لـ AGI',
              language: 'Urdu',
              segments: [{ avg_logprob: -0.30, no_speech_prob: 0.03 }],
            }),
        };
      }
      if (lang === 'en') {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              text: 'It did not find the trigger button update for AGI.',
              language: 'English',
              segments: [{ avg_logprob: -0.14, no_speech_prob: 0.02 }],
            }),
        };
      }
      if (lang === 'ar') {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              text: 'لم تجد أيضاً زر التفجير تحديث لـ AGI',
              language: 'Arabic',
              segments: [{ avg_logprob: -0.45, no_speech_prob: 0.03 }],
            }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            text: 'It did not find the trigger button update for AGI.',
            language: 'English',
            segments: [{ avg_logprob: -0.16, no_speech_prob: 0.02 }],
          }),
      };
    },
    fsImpl: { readFile: async () => Buffer.from('RIFF0000WAVE') },
  });

  assert.equal(calls.length, 4);
  assert.deepEqual(
    calls.slice(1).sort(),
    ['whisper-large-v3-turbo:auto', 'whisper-large-v3:ar', 'whisper-large-v3:en']
  );
  assert.equal(out.stdout, 'It did not find the trigger button update for AGI.');
});

test('bilingual: ar-en Pass 1 strips Arabic dict terms from prompt while keeping full Unicode dict replacement and ar mode hints', async () => {
  const dict = [
    { from: 'فوكسا', to: 'Voxa' },
    { from: 'تي ثري', to: 'T3 Code' },
    { from: 'جيت هب', to: 'GitHub' },
    { from: 'ملاحظه', to: 'ملاحظة' },
    { from: 'تقرير', to: 'تقرير المهمة' },
  ];

  assert.equal(bilingual.sanitizeDictHint(dict, 280, { excludeArabic: true }), 'Voxa, T3 Code, GitHub');
  assert.equal(
    bilingual.sanitizeDictHint(dict),
    'Voxa, T3 Code, GitHub, ملاحظة, تقرير المهمة'
  );

  const arEnPlan = bilingual.buildWhisperPlan({ lang: 'ar-en' }, dict, {});
  assert.equal(arEnPlan.prompt, 'Voxa, T3 Code, GitHub');
  assert.equal(bilingual.hasArabic(arEnPlan.prompt), false);

  const arPlan = bilingual.buildWhisperPlan({ lang: 'ar' }, dict, {});
  assert.match(arPlan.prompt, /ملاحظة/);
  assert.match(arPlan.prompt, /تقرير المهمة/);

  const calls = [];
  const out = await bilingual.executeGroqTranscription({
    parsed: { apiKey: 'gsk_dummy', filePath: 'dict-filter.wav' },
    cfg: { lang: 'ar-en' },
    dict,
    fetchImpl: async (_url, init) => {
      const model = init.body.get('model');
      const lang = init.body.get('language');
      const prompt = init.body.get('prompt');
      calls.push({ model, lang, prompt });
      if (model === 'whisper-large-v3' && !lang) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              text: 'افتح فوكسا واكتب ملاحظه جديدة',
              language: 'Urdu',
              segments: [{ avg_logprob: -0.60, no_speech_prob: 0.03 }],
            }),
        };
      }
      if (lang === 'ar') {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              text: 'افتح فوكسا واكتب ملاحظه جديدة',
              language: 'Arabic',
              segments: [{ avg_logprob: -0.18, no_speech_prob: 0.02 }],
            }),
        };
      }
      if (lang === 'en') {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              text: 'Open Voxa and write a note',
              language: 'English',
              segments: [{ avg_logprob: -0.68, no_speech_prob: 0.04 }],
            }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            text: 'افتح فوكسا واكتب ملاحظه جديدة',
            language: 'Arabic',
            segments: [{ avg_logprob: -0.20, no_speech_prob: 0.02 }],
          }),
      };
    },
    fsImpl: { readFile: async () => Buffer.from('RIFF0000WAVE') },
  });

  // Pass 1 and forced-en omit Arabic dict terms; Case B forced-ar retains full Unicode dictHint.
  assert.equal(calls[0].prompt, 'Voxa, T3 Code, GitHub');
  const arCall = calls.find((c) => c.lang === 'ar');
  const enCall = calls.find((c) => c.lang === 'en');
  assert.equal(enCall.prompt, 'Voxa, T3 Code, GitHub');
  assert.equal(arCall.prompt, 'Voxa, T3 Code, GitHub, ملاحظة, تقرير المهمة');
  // Final text still applies full Unicode dictionary replacement (both Latin and Arabic entries).
  assert.equal(out.stdout, 'افتح Voxa واكتب ملاحظة جديدة');
});
