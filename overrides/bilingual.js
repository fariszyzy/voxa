'use strict';

const fs = require('fs');
const path = require('path');
const { ARABIC_LETTER, classifyDictation, preservesDictation } = require('./dictation-language');

const LANG_AR_EN = 'ar-en';
const LANG_AR = 'ar';
const WHISPER_MODEL_BILINGUAL = 'whisper-large-v3';
const WHISPER_MODEL_DEFAULT = 'whisper-large-v3-turbo';

const EXTRA_LANGUAGE_OPTIONS = [
  { value: LANG_AR_EN, label: 'Arabic + English (mixed)' },
  { value: LANG_AR, label: 'Arabic' },
];

// Whisper uses examples of the desired script and spelling as decoder context.
const ARABIC_WHISPER_SEED = 'ملاحظة: أستخدم API و GitHub و shortcut في الكود والعمل بشكل طبيعي.';
const BILINGUAL_WHISPER_SEED =
  `${ARABIC_WHISPER_SEED} Check the log, وبعدها restart the app.`;

const BILINGUAL_CHAT_SYSTEM_PROMPT = [
  'You are a bilingual Arabic/English dictation post-processor.',
  'Preserve the language and script used in each part of the dictation. NEVER translate Arabic into English or English into Arabic, and never transliterate between scripts.',
  'Preserve any switch between scripts, even a single word or a whole sentence. Keep product names, identifiers, filenames and URLs as written.',
  'Output ONLY the final cleaned text with no preamble, quotes, or commentary.',
].join('\n');

function hasArabic(text) {
  return ARABIC_LETTER.test(String(text || ''));
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sanitizeDictHint(dict, maxLen = 280) {
  if (!Array.isArray(dict) || dict.length === 0) return '';
  const seen = new Set();
  const terms = [];
  for (const item of dict) {
    const raw = item && typeof item.to === 'string' ? item.to.trim() : '';
    if (!raw) continue;
    // Keep Unicode letters (Arabic + Latin + others), digits, spaces, and common code/brand punctuation.
    const clean = raw.replace(/[^\p{L}\p{N} ,.\-_/+:]/gu, '').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(clean);
  }
  return terms.join(', ').slice(0, maxLen).trim();
}

function applyUnicodeDict(text, dict) {
  let out = String(text ?? '');
  if (!out || !Array.isArray(dict) || dict.length === 0) return out;

  const entries = dict
    .filter((d) => d && typeof d.from === 'string' && d.from.trim())
    .sort((a, b) => b.from.trim().length - a.from.trim().length);

  for (const d of entries) {
    const from = d.from.trim();
    const to = typeof d.to === 'string' ? d.to : '';
    const re = new RegExp(
      `(?<![\\p{L}\\p{N}_])${escapeRegExp(from)}(?![\\p{L}\\p{N}_])`,
      'giu'
    );
    out = out.replace(re, to);
  }
  return out;
}

function parseGroqTranscriptionCmd(cmd) {
  const s = String(cmd || '');
  if (!s.includes('https://api.groq.com/openai/v1/audio/transcriptions')) {
    return null;
  }
  const authMatch = s.match(/Authorization:\s*Bearer\s+([^\s"']+)/i);
  const fileMatch = s.match(/-F\s+"file=@([^"]+)"/i);
  if (!authMatch || !fileMatch) return null;

  const modelMatch = s.match(/-F\s+"model=([^"]+)"/i);
  const langMatch = s.match(/-F\s+"language=([^"]+)"/i);
  const promptMatch = s.match(/-F\s+"prompt=([^"]*)"/i);

  return {
    apiKey: authMatch[1],
    filePath: fileMatch[1],
    model: modelMatch ? modelMatch[1] : WHISPER_MODEL_DEFAULT,
    language: langMatch ? langMatch[1] : null,
    prompt: promptMatch ? promptMatch[1] : '',
  };
}

function parseGroqChatCmd(cmd) {
  const s = String(cmd || '');
  if (!s.includes('https://api.groq.com/openai/v1/chat/completions')) {
    return null;
  }
  const authMatch = s.match(/Authorization:\s*Bearer\s+([^\s"']+)/i);
  const dataMatch = s.match(/--data-binary\s+"@([^"]+)"/i);
  if (!authMatch || !dataMatch) return null;

  return {
    apiKey: authMatch[1],
    bodyPath: dataMatch[1],
  };
}

function buildWhisperPlan(cfg = {}, dict = [], parsed = {}) {
  const lang =
    parsed && parsed.language !== undefined
      ? parsed.language || 'auto'
      : (cfg && cfg.lang) || 'auto';
  const dictHint = sanitizeDictHint(dict);

  if (lang === LANG_AR_EN) {
    const prompt = dictHint
      ? `${BILINGUAL_WHISPER_SEED} ${dictHint}`.slice(0, 380)
      : BILINGUAL_WHISPER_SEED;
    return {
      model: WHISPER_MODEL_BILINGUAL,
      language: null, // Let whisper-large-v3 detect Arabic vs pure English without translating English into Arabic.
      fallbackLanguage: LANG_AR, // Retry with Arabic if Whisper misdetects a 3rd language (e.g. Urdu/Persian).
      prompt,
      seedPrompt: BILINGUAL_WHISPER_SEED,
      isBilingual: true,
    };
  }

  if (lang === LANG_AR) {
    const prompt = dictHint
      ? `${ARABIC_WHISPER_SEED} ${dictHint}`.slice(0, 380)
      : ARABIC_WHISPER_SEED;
    return {
      model: WHISPER_MODEL_BILINGUAL,
      language: LANG_AR,
      fallbackLanguage: null,
      prompt,
      seedPrompt: ARABIC_WHISPER_SEED,
      isBilingual: true,
    };
  }

  if (lang === 'auto') {
    return {
      model: WHISPER_MODEL_BILINGUAL,
      language: null,
      fallbackLanguage: null,
      prompt: dictHint,
      seedPrompt: '',
      isBilingual: false,
    };
  }

  return {
    model: parsed.model || WHISPER_MODEL_DEFAULT,
    language: lang,
    fallbackLanguage: null,
    prompt: dictHint || parsed.prompt || '',
    seedPrompt: '',
    isBilingual: false,
  };
}

function normalizeForMatch(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function isArabicOrEnglishLabel(langLabel) {
  const v = String(langLabel || '').trim().toLowerCase();
  return v === 'ar' || v === 'arabic' || v === 'en' || v === 'english';
}

function isLikelyPromptHallucination(text, promptUsed, segments) {
  const normText = normalizeForMatch(text);
  if (!normText) return false;

  if (Array.isArray(segments) && segments.length > 0) {
    const allSilent = segments.every(
      (seg) => typeof seg.no_speech_prob === 'number' && seg.no_speech_prob >= 0.85
    );
    if (allSilent) return true;
  }

  const normPrompt = normalizeForMatch(promptUsed);
  if (!normPrompt || !normPrompt.includes(normText)) return false;
  // A real utterance can match a phrase in the example. Retrying it without
  // context can erase a language switch. Still retry a full prompt echo.
  const speechDetected = Array.isArray(segments) && segments.some(
    (seg) => typeof seg.no_speech_prob === 'number' && seg.no_speech_prob < 0.5
  );
  if (speechDetected && normPrompt !== normText) return false;
  return String(text).trim().split(/\s+/u).length >= 3;
}

async function callGroqWhisper({
  apiKey,
  wavBytes,
  fileName,
  model,
  language,
  prompt,
  fetchImpl = global.fetch,
}) {
  const fd = new FormData();
  fd.append('file', new Blob([wavBytes], { type: 'audio/wav' }), fileName || 'audio.wav');
  fd.append('model', model);
  fd.append('response_format', 'verbose_json');
  fd.append('temperature', '0');
  if (language) fd.append('language', language);
  if (prompt) fd.append('prompt', prompt);

  const res = await fetchImpl('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: fd,
    signal: AbortSignal.timeout(55000),
  });

  const rawBody = await res.text();
  if (!res.ok) {
    return { ok: false, rawBody, status: res.status };
  }
  try {
    const json = JSON.parse(rawBody);
    return {
      ok: true,
      text: String(json.text || '').trim(),
      language: json.language || '',
      segments: Array.isArray(json.segments) ? json.segments : [],
    };
  } catch {
    return { ok: true, text: rawBody.trim(), language: '', segments: [] };
  }
}

async function executeGroqTranscription({
  parsed,
  cfg = {},
  dict = [],
  fetchImpl = global.fetch,
  fsImpl = fs.promises,
}) {
  const wavBytes = await fsImpl.readFile(parsed.filePath);
  const fileName = path.basename(parsed.filePath) || 'audio.wav';
  const plan = buildWhisperPlan(cfg, dict, parsed);

  let result = await callGroqWhisper({
    apiKey: parsed.apiKey,
    wavBytes,
    fileName,
    model: plan.model,
    language: plan.language,
    prompt: plan.prompt,
    fetchImpl,
  });

  if (!result.ok) {
    return { stdout: result.rawBody, stderr: `HTTP ${result.status}`, code: 1 };
  }

  // The response language describes the recording as a whole. Keep a mixed
  // transcript even if that single label is wrong.
  if (plan.fallbackLanguage && result.language && !isArabicOrEnglishLabel(result.language)) {
    const { arabic, latin } = classifyDictation(result.text);
    if (!arabic || !latin) {
      const retryLang = await callGroqWhisper({
        apiKey: parsed.apiKey,
        wavBytes,
        fileName,
        model: plan.model,
        language: plan.fallbackLanguage,
        prompt: plan.prompt,
        fetchImpl,
      });
      if (retryLang.ok) result = retryLang;
    }
  }

  // Guard 2: If near-silent audio caused Whisper to echo the conditioning prompt, retry without prompt.
  if (
    plan.prompt &&
    isLikelyPromptHallucination(result.text, plan.prompt, result.segments)
  ) {
    const retryClean = await callGroqWhisper({
      apiKey: parsed.apiKey,
      wavBytes,
      fileName,
      model: plan.model,
      language: plan.language,
      prompt: '',
      fetchImpl,
    });
    if (retryClean.ok) {
      result = retryClean;
    }
  }

  const finalText = applyUnicodeDict(result.text, dict).trim();
  return { stdout: finalText, stderr: '', code: 0 };
}

function extractDictatedText(userPrompt) {
  const m = String(userPrompt || '').match(/\nDictated text:\n"""([\s\S]*?)"""\s*$/);
  return m ? m[1] : null;
}

function prepareDictationCleanup(payload, cfg, dict) {
  if (!Array.isArray(payload?.messages)) return { payload };
  const lastMsg = payload.messages.at(-1);
  if (!lastMsg || lastMsg.role !== 'user' || typeof lastMsg.content !== 'string') {
    return { payload };
  }

  // Command Mode and Custom can deliberately ask for a translation.
  if (
    cfg?.mode === 'custom' || cfg?.mode === 'raw' || cfg?.aiClean === false ||
    lastMsg.content.startsWith('You are a writing assistant inside a dictation app.')
  ) {
    return { payload };
  }

  const dictated = extractDictatedText(lastMsg.content);
  if (dictated === null) return { payload };

  const lang = cfg?.lang || 'auto';
  if (lang !== LANG_AR_EN && lang !== LANG_AR && !(lang === 'auto' && hasArabic(dictated))) {
    return { payload };
  }

  const classification = classifyDictation(dictated);
  if (classification.kind === 'ambiguous') return { payload, dictated, classification };

  let updatedUser = lastMsg.content;
  const unicodeTerms = sanitizeDictHint(dict);
  if (unicodeTerms && updatedUser.includes('Spell these terms exactly: (none).')) {
    updatedUser = updatedUser.replace(
      'Spell these terms exactly: (none).',
      `Spell these terms exactly: ${unicodeTerms}.`
    );
  }

  const preservation = {
    mixed: 'Keep every word in its original script and order. Apply punctuation, capitalization, spacing or list formatting only.',
    arabic: 'Keep the text and any labels in Arabic script.',
    latin: 'Keep the text and any labels in Latin script.',
  }[classification.kind];
  updatedUser = updatedUser.replace(/\nDictated text:\n"""/, (marker) =>
    `\nIMPORTANT: ${preservation} Keep [[NL]] and [[NP]] as written. Never translate or transliterate.${marker}`
  );

  const messages = payload.messages.slice(0, -1);
  if (!messages.some((m) => m && m.role === 'system')) {
    messages.unshift({ role: 'system', content: BILINGUAL_CHAT_SYSTEM_PROMPT });
  }
  messages.push({ ...lastMsg, content: updatedUser });

  return { payload: { ...payload, messages }, dictated, classification };
}

function augmentChatPayload(payload, cfg = {}, dict = []) {
  return prepareDictationCleanup(payload, cfg, dict).payload;
}

async function executeGroqChat({
  parsed,
  cfg = {},
  dict = [],
  fetchImpl = global.fetch,
  fsImpl = fs.promises,
}) {
  const rawJson = await fsImpl.readFile(parsed.bodyPath, 'utf8');
  const { payload, dictated, classification } = prepareDictationCleanup(JSON.parse(rawJson), cfg, dict);
  const fallback = classification && {
    stdout: JSON.stringify({ choices: [{ message: { content: applyUnicodeDict(dictated, dict) } }] }),
    stderr: '',
    code: 0,
  };
  if (classification?.kind === 'ambiguous') return fallback;

  let res;
  let bodyText;
  try {
    res = await fetchImpl('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${parsed.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(25000),
    });
    bodyText = await res.text();
  } catch (error) {
    if (fallback) return fallback;
    throw error;
  }
  if (!res.ok) {
    return fallback || { stdout: bodyText, stderr: `HTTP ${res.status}`, code: 1 };
  }

  try {
    const json = JSON.parse(bodyText);
    const message = json?.choices?.[0]?.message;
    const content = message?.content;
    if (fallback && (typeof content !== 'string' || !preservesDictation(dictated, content, classification))) {
      return fallback;
    }
    if (typeof content === 'string') {
      message.content = applyUnicodeDict(content, dict);
    }
    return { stdout: JSON.stringify(json), stderr: '', code: 0 };
  } catch {
    return fallback || { stdout: bodyText, stderr: '', code: 0 };
  }
}

module.exports = {
  LANG_AR_EN,
  LANG_AR,
  WHISPER_MODEL_BILINGUAL,
  WHISPER_MODEL_DEFAULT,
  EXTRA_LANGUAGE_OPTIONS,
  BILINGUAL_WHISPER_SEED,
  BILINGUAL_CHAT_SYSTEM_PROMPT,
  hasArabic,
  sanitizeDictHint,
  applyUnicodeDict,
  parseGroqTranscriptionCmd,
  parseGroqChatCmd,
  buildWhisperPlan,
  isArabicOrEnglishLabel,
  isLikelyPromptHallucination,
  executeGroqTranscription,
  extractDictatedText,
  augmentChatPayload,
  executeGroqChat,
};
