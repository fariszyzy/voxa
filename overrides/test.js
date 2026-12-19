'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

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
    fetchImpl: async (_url, init) => ({
      ok: true,
      text: async () => JSON.stringify({
        text: init.body.has('prompt') ? phrase : 'Then restart the app.',
        language: 'English',
        segments: [{ no_speech_prob: 0.01 }],
      }),
    }),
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
  assert.deepEqual(prompts, [bilingual.BILINGUAL_WHISPER_SEED]);
});

test('renderer-patch: builds valid JS containing ar-en option and elevation flag', () => {
  const script = buildRendererPatchScript({ elevated: true, savedLang: 'ar-en' });
  assert.match(script, /"ar-en"/);
  assert.match(script, /"elevated":true/);
  // Ensure syntactically valid JS.
  new Function(script);
});
