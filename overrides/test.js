'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const elevate = require('./elevate');
const bilingual = require('./bilingual');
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

test('bilingual: buildWhisperPlan selects whisper-large-v3 + auto + ar fallback for ar-en', () => {
  const plan = bilingual.buildWhisperPlan({ lang: 'ar-en' }, [{ from: 'v', to: 'Voxa' }], {});
  assert.equal(plan.model, 'whisper-large-v3');
  assert.equal(plan.language, null);
  assert.equal(plan.fallbackLanguage, 'ar');
  assert.match(plan.prompt, /Voxa/);
  assert.equal(bilingual.hasArabic(plan.prompt), true);
});

test('bilingual: executeGroqTranscription retries with ar when ar-en misdetects a 3rd language', async () => {
  const calls = [];
  const fakeFetch = async (_url, init) => {
    const lang = init.body.get('language');
    const model = init.body.get('model');
    calls.push({ model, lang });
    if (!lang) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ text: 'garbled', language: 'Urdu', segments: [] }),
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          text: 'أريد إصلاح shortcut في فوقسر',
          language: 'Arabic',
          segments: [{ no_speech_prob: 0.05 }],
        }),
    };
  };

  const out = await bilingual.executeGroqTranscription({
    parsed: { apiKey: 'gsk_dummy', filePath: 'fake.wav' },
    cfg: { lang: 'ar-en' },
    dict: [{ from: 'فوقسر', to: 'Voxa' }],
    fetchImpl: fakeFetch,
    fsImpl: { readFile: async () => Buffer.from('RIFF0000WAVE') },
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].model, 'whisper-large-v3');
  assert.equal(calls[0].lang, null);
  assert.equal(calls[1].lang, 'ar');
  assert.equal(out.code, 0);
  assert.equal(out.stdout, 'أريد إصلاح shortcut في Voxa');
});

test('bilingual: executeGroqTranscription retries without prompt on prompt hallucination', async () => {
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
    cfg: { lang: 'ar-en' },
    dict: [],
    fetchImpl: fakeFetch,
    fsImpl: { readFile: async () => Buffer.from('RIFF0000WAVE') },
  });

  assert.equal(prompts.length, 2);
  assert.notEqual(prompts[0], '');
  assert.equal(prompts[1], '');
  assert.equal(out.stdout, '');
});

test('bilingual: augmentChatPayload injects system rule for ar-en dictation but skips Command Mode', () => {
  const dictationPayload = {
    model: 'openai/gpt-oss-20b',
    messages: [
      {
        role: 'user',
        content:
          'Turn this dictated text into a prompt.\nSpell these terms exactly: (none).\nDictated text:\n"""افتح ملف index.html وصلح الـ bug"""',
      },
    ],
  };
  const aug = bilingual.augmentChatPayload(dictationPayload, { lang: 'ar-en' }, [
    { from: 'فوقسر', to: 'Voxa' },
  ]);
  assert.equal(aug.messages.length, 2);
  assert.equal(aug.messages[0].role, 'system');
  assert.match(aug.messages[0].content, /NEVER translate Arabic into English/);
  assert.match(aug.messages[1].content, /Spell these terms exactly: Voxa\./);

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

test('renderer-patch: builds valid JS containing ar-en option and elevation flag', () => {
  const script = buildRendererPatchScript({ elevated: true, savedLang: 'ar-en' });
  assert.match(script, /"ar-en"/);
  assert.match(script, /"elevated":true/);
  // Ensure syntactically valid JS.
  new Function(script);
});
