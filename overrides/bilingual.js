'use strict';

const fs = require('fs');
const path = require('path');
const { ARABIC_LETTER, classifyDictation, preservesDictation } = require('./dictation-language');

const LANG_AR_EN = 'ar-en';
const LANG_AR = 'ar';
const WHISPER_MODEL_BILINGUAL = 'whisper-large-v3';
const WHISPER_MODEL_DEFAULT = 'whisper-large-v3-turbo';
const COHERENCE_JUDGE_MODEL = 'openai/gpt-oss-20b';
const LATIN_LETTER = /(?=\p{L})\p{Script=Latin}/u;
const URDU_PERSIAN_SCRIPT = /[پچژگکھیےہ]/u;
const DIAG_LOG_MAX_LINES = 200;

const EXTRA_LANGUAGE_OPTIONS = [
  { value: LANG_AR_EN, label: 'Arabic + English (mixed)' },
  { value: LANG_AR, label: 'Arabic' },
];

// Whisper uses examples of the desired script and spelling as decoder context.
// Used for Arabic-only mode; ar-en Pass 1 intentionally omits this to avoid biasing English speech toward Arabic.
const ARABIC_WHISPER_SEED = 'ملاحظة: أستخدم API و GitHub و shortcut في الكود والعمل بشكل طبيعي.';
const BILINGUAL_WHISPER_SEED =
  `${ARABIC_WHISPER_SEED} Check the log, وبعدها restart the app.`;

const BILINGUAL_CHAT_SYSTEM_PROMPT = [
  'You are a bilingual Arabic/English dictation post-processor.',
  'Preserve the language and script used in each part of the dictation. NEVER translate Arabic into English or English into Arabic, and never transliterate between scripts.',
  'Preserve any switch between scripts, even a single word or a whole sentence. Keep product names, identifiers, filenames and URLs as written.',
  'Output ONLY the final cleaned text with no preamble, quotes, or commentary.',
].join('\n');

const COHERENCE_JUDGE_PROMPT =
  'Two Whisper transcriptions of the SAME audio clip (one decoded as Arabic, one forced as English). Reply with ONLY `EN` if the Arabic looks like a garbled/nonsensical Whisper cross-language translation of English speech while the English is natural and coherent. Otherwise reply with ONLY `AR`.';

// Unambiguous subtitle boilerplate/credits that can appear anywhere in a transcript.
const SUBTITLE_UNAMBIGUOUS_BODY =
  '(?:اشترك(?:وا)?\\s+في\\s+القناة' +
  '|لا\\s+تنس(?:وا|ى)?\\s+الاشتراك' +
  '|شكر\\u064B?ا\\u064B?\\s+للمشاهدة' +
  '|الترجمة\\s+العربية(?:\\s+\\p{Script=Arabic}{2,}){0,3}' +
  '|ترجمة\\s+نانسي\\s+قنقر' +
  '|(?:ترجمة|ترجمه)\\s+(?:وتعليق|ومونتاج|وتدقيق)' +
  '|(?:ترجمة|ترجمه|تدقيق)\\s*[:\\-]\\s*\\p{Script=Arabic}{2,}(?:\\s+\\p{Script=Arabic}{2,}){0,2})';

const SUBTITLE_COLON_CREDIT_RE =
  /^(?:ترجمة|ترجمه|تدقيق)\s*[:\-]\s*\p{Script=Arabic}{2,}(?:\s+\p{Script=Arabic}{2,}){0,2}\s*[.،,؟!…]*$/u;

const SUBTITLE_UNAMBIGUOUS_RE = new RegExp(
  `(?:^|[\\s،,.!؟:;()\\-–—])${SUBTITLE_UNAMBIGUOUS_BODY}`,
  'u'
);

const SUBTITLE_UNAMBIGUOUS_TAIL_RE = new RegExp(
  `([\\s،,\\-–—.!؟\\n]+)(${SUBTITLE_UNAMBIGUOUS_BODY})\\s*[.،,؟!…]*$`,
  'u'
);

// Trailing translator credit ONLY at the end after start-of-string or sentence-ending punctuation.
const SUBTITLE_TAIL_CREDIT_BODY =
  '(?:ترجمة|ترجمه|تدقيق)\\s+(?!ال)(?!(?:هذا|هذه|ذلك|تلك|سريعة|فورية|دقيقة|عربية|إنجليزية|مباشرة|يدوية|آلية|تلقائية)(?![\\p{L}\\p{N}_]))\\p{Script=Arabic}{2,}\\s+\\p{Script=Arabic}{2,}(?:\\s+\\p{Script=Arabic}{2,})?';

const SUBTITLE_TAIL_CREDIT_RE = new RegExp(
  `(^|[.!؟\\n]\\s*)(${SUBTITLE_TAIL_CREDIT_BODY})\\s*[.،,؟!…]*$`,
  'u'
);

const SILENCE_HALLUCINATION_PHRASES = new Set([
  'you',
  'bye',
  'bye bye',
  'goodbye',
  'thanks',
  'thank you',
  'thank you for watching',
  'thanks for watching',
  'thank you for listening',
  'thanks for listening',
  'see you next time',
  'please subscribe',
  'subscribe',
  'شكرا للمشاهدة',
  'اشتركوا في القناة',
  'اشترك في القناة',
  'لا تنسوا الاشتراك',
  'لا تنسوا الاشتراك في القناة',
  'الى اللقاء',
  'مع السلامة',
  'ترجمة نانسي قنقر',
]);

function hasArabic(text) {
  return ARABIC_LETTER.test(String(text || ''));
}

function hasLatin(text) {
  return LATIN_LETTER.test(String(text || ''));
}

function hasUrduPersianScript(text) {
  return URDU_PERSIAN_SCRIPT.test(String(text || ''));
}

function countScriptWords(text) {
  const tokens = String(text || '').trim().split(/\s+/u).filter(Boolean);
  let arabicWords = 0;
  let latinWords = 0;
  for (const token of tokens) {
    if (ARABIC_LETTER.test(token)) arabicWords += 1;
    if (LATIN_LETTER.test(token)) latinWords += 1;
  }
  return { arabicWords, latinWords };
}

function isArabicLabel(langLabel) {
  const v = String(langLabel || '').trim().toLowerCase();
  return v === 'ar' || v === 'arabic';
}

function isEnglishLabel(langLabel) {
  const v = String(langLabel || '').trim().toLowerCase();
  return v === 'en' || v === 'english';
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sanitizeDictHint(dict, maxLen = 280, options = {}) {
  const { excludeArabic = false } = options || {};
  if (!Array.isArray(dict) || dict.length === 0) return '';
  const seen = new Set();
  const terms = [];
  for (const item of dict) {
    const raw = item && typeof item.to === 'string' ? item.to.trim() : '';
    if (!raw) continue;
    // Keep Unicode letters (Arabic + Latin + others), digits, spaces, and common code/brand punctuation.
    const clean = raw.replace(/[^\p{L}\p{N} ,.\-_/+:]/gu, '').trim();
    if (!clean) continue;
    if (excludeArabic && hasArabic(clean)) continue;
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
    // Do NOT inject BILINGUAL_WHISPER_SEED or Arabic-script dictionary terms on Pass 1:
    // Arabic script in the prompt biases whisper-large-v3 toward Arabic even on pure English speech.
    return {
      model: WHISPER_MODEL_BILINGUAL,
      language: null, // Let whisper-large-v3 detect Arabic vs pure English without translating English into Arabic.
      fallbackLanguage: null, // 3rd-language retries run both en & ar + turbo in parallel in executeGroqTranscription.
      prompt: sanitizeDictHint(dict, 280, { excludeArabic: true }),
      seedPrompt: '',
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
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[أإآ]/g, 'ا')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function isArabicOrEnglishLabel(langLabel) {
  return isArabicLabel(langLabel) || isEnglishLabel(langLabel);
}

function computeSpeechMetrics(segments) {
  if (!Array.isArray(segments) || segments.length === 0) {
    return {
      avgLogprob: null,
      maxCompressionRatio: null,
      minNoSpeechProb: null,
      maxNoSpeechProb: null,
      allSilent: false,
    };
  }

  const noSpeechProbs = [];
  for (const seg of segments) {
    if (seg && typeof seg.no_speech_prob === 'number' && Number.isFinite(seg.no_speech_prob)) {
      noSpeechProbs.push(seg.no_speech_prob);
    }
  }
  const minNoSpeechProb = noSpeechProbs.length > 0 ? Math.min(...noSpeechProbs) : null;
  const maxNoSpeechProb = noSpeechProbs.length > 0 ? Math.max(...noSpeechProbs) : null;

  const allSilent = segments.every(
    (seg) =>
      seg &&
      typeof seg.no_speech_prob === 'number' &&
      Number.isFinite(seg.no_speech_prob) &&
      seg.no_speech_prob >= 0.85
  );

  if (allSilent) {
    return {
      avgLogprob: null,
      maxCompressionRatio: null,
      minNoSpeechProb,
      maxNoSpeechProb,
      allSilent: true,
    };
  }

  const active = segments.filter((seg) => {
    if (!seg || typeof seg !== 'object') return false;
    if (typeof seg.no_speech_prob === 'number' && Number.isFinite(seg.no_speech_prob)) {
      return seg.no_speech_prob < 0.85;
    }
    return true;
  });

  const logprobSegs = active.filter(
    (seg) => typeof seg.avg_logprob === 'number' && Number.isFinite(seg.avg_logprob)
  );
  let avgLogprob = null;
  if (logprobSegs.length > 0) {
    const allHaveDuration = logprobSegs.every(
      (seg) =>
        typeof seg.start === 'number' &&
        Number.isFinite(seg.start) &&
        typeof seg.end === 'number' &&
        Number.isFinite(seg.end) &&
        seg.end > seg.start
    );
    if (allHaveDuration) {
      let weightedSum = 0;
      let totalWeight = 0;
      for (const seg of logprobSegs) {
        const w = seg.end - seg.start;
        weightedSum += seg.avg_logprob * w;
        totalWeight += w;
      }
      avgLogprob = totalWeight > 0 ? weightedSum / totalWeight : null;
    } else {
      avgLogprob = logprobSegs.reduce((sum, seg) => sum + seg.avg_logprob, 0) / logprobSegs.length;
    }
  }

  const compRatios = active
    .map((seg) => seg.compression_ratio)
    .filter((v) => typeof v === 'number' && Number.isFinite(v));
  const maxCompressionRatio = compRatios.length > 0 ? Math.max(...compRatios) : null;

  return {
    avgLogprob,
    maxCompressionRatio,
    minNoSpeechProb,
    maxNoSpeechProb,
    allSilent: false,
  };
}

function hasArabicSubtitleHallucination(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  return SUBTITLE_UNAMBIGUOUS_RE.test(s) || SUBTITLE_TAIL_CREDIT_RE.test(s);
}

function stripSubtitleCreditTail(text) {
  const s = String(text || '').trim();
  if (!s) return s;
  const m = s.match(SUBTITLE_TAIL_CREDIT_RE) || s.match(SUBTITLE_UNAMBIGUOUS_TAIL_RE);
  if (!m) return s;
  const sep = m[1] || '';
  const body = m[2] || '';
  const rawPrefix = s.slice(0, m.index).trim();
  if (!rawPrefix) return s;
  const punctMatch = sep.match(/[.!؟]+/u);
  const prefix = punctMatch ? `${rawPrefix}${punctMatch[0]}` : rawPrefix;
  const words = rawPrefix.split(/\s+/u).filter(Boolean);
  const hasSentenceSep = /[.!؟\n]/u.test(sep);
  const isExplicitColonCredit = hasSentenceSep && SUBTITLE_COLON_CREDIT_RE.test(body);
  // Require substantial preceding speech so we never erase legitimate utterances about translation.
  if (!isExplicitColonCredit && words.length < 3 && prefix.length < 15) return s;
  return prefix;
}

function isLikelySilenceHallucination(text, segments) {
  const norm = normalizeForMatch(text);
  if (!norm) return false;
  if (!Array.isArray(segments) || segments.length === 0) return false;

  const highSilence = segments.every(
    (seg) =>
      seg &&
      typeof seg.no_speech_prob === 'number' &&
      Number.isFinite(seg.no_speech_prob) &&
      seg.no_speech_prob >= 0.65
  );
  if (!highSilence) return false;

  if (SILENCE_HALLUCINATION_PHRASES.has(norm)) return true;
  const wordCount = norm.split(' ').length;
  if (wordCount <= 10 && (norm.startsWith('subtitles by ') || norm.includes('amara org'))) {
    return true;
  }
  if (wordCount <= 8 && hasArabicSubtitleHallucination(text)) return true;
  return false;
}

function chooseBilingualCandidate({ arCandidate, enCandidate, turboVote } = {}) {
  const arText = arCandidate && arCandidate.ok ? String(arCandidate.text || '').trim() : '';
  const enText = enCandidate && enCandidate.ok ? String(enCandidate.text || '').trim() : '';
  const arOk = Boolean(arText);
  const enOk = Boolean(enText);

  const arMetrics = arCandidate && arCandidate.ok ? computeSpeechMetrics(arCandidate.segments) : computeSpeechMetrics([]);
  const enMetrics = enCandidate && enCandidate.ok ? computeSpeechMetrics(enCandidate.segments) : computeSpeechMetrics([]);
  const turboOk = Boolean(turboVote && turboVote.ok);
  const turboMetrics = turboOk ? computeSpeechMetrics(turboVote.segments) : null;

  if (!enOk || !hasLatin(enText)) {
    return {
      winner: 'ar',
      candidate: arCandidate,
      reason: !enOk ? 'en_unavailable' : 'en_no_latin',
      borderlineForCoherence: false,
      arMetrics,
      enMetrics,
      turboMetrics,
    };
  }
  if (!arOk) {
    return {
      winner: 'en',
      candidate: enCandidate,
      reason: 'ar_empty_or_failed',
      borderlineForCoherence: false,
      arMetrics,
      enMetrics,
      turboMetrics,
    };
  }

  const arLogprob = arMetrics.avgLogprob;
  const enLogprob = enMetrics.avgLogprob;
  const arSubHalluc = hasArabicSubtitleHallucination(arText);
  const arLoop = arMetrics.maxCompressionRatio != null && arMetrics.maxCompressionRatio > 2.4;
  const enLoop = enMetrics.maxCompressionRatio != null && enMetrics.maxCompressionRatio > 2.4;

  const turboText = turboOk ? String(turboVote.text || '').trim() : '';
  const turboIsEnglish =
    turboOk && isEnglishLabel(turboVote.language) && !hasArabic(turboText) && hasLatin(turboText);
  const turboIsArabic =
    turboOk && (isArabicLabel(turboVote.language) || hasArabic(turboText));

  const enIsClean =
    !enLoop &&
    hasLatin(enText) &&
    !hasArabic(enText) &&
    (enLogprob === null || enLogprob > -0.65);

  const logprobDiff = enLogprob !== null && arLogprob !== null ? enLogprob - arLogprob : null;

  // Rule 1: Explicit Arabic subtitle hallucination (e.g. "ترجمة نانسي قنقر").
  if (arSubHalluc && enIsClean && (turboIsEnglish || (logprobDiff !== null && logprobDiff >= -0.05))) {
    return {
      winner: 'en',
      candidate: enCandidate,
      reason: 'ar_subtitle_hallucination',
      borderlineForCoherence: false,
      arMetrics,
      enMetrics,
      turboMetrics,
    };
  }

  // Rule 2: Strong acoustic win for English.
  if (
    enIsClean &&
    logprobDiff !== null &&
    ((turboOk && logprobDiff >= 0.12 && !turboIsArabic) || (!turboOk && logprobDiff >= 0.15))
  ) {
    return {
      winner: 'en',
      candidate: enCandidate,
      reason: 'en_acoustic_win',
      borderlineForCoherence: false,
      arMetrics,
      enMetrics,
      turboMetrics,
    };
  }

  // Rule 3: Independent zero-prompt turbo English vote + non-inferior English acoustics.
  if (enIsClean && turboIsEnglish && (logprobDiff === null || logprobDiff >= -0.08)) {
    return {
      winner: 'en',
      candidate: enCandidate,
      reason: 'turbo_en_confirmed',
      borderlineForCoherence: false,
      arMetrics,
      enMetrics,
      turboMetrics,
    };
  }

  // Rule 4: Arabic compression loop with clean English.
  if (arLoop && enIsClean && (logprobDiff === null || logprobDiff >= -0.05)) {
    return {
      winner: 'en',
      candidate: enCandidate,
      reason: 'ar_compression_loop',
      borderlineForCoherence: false,
      arMetrics,
      enMetrics,
      turboMetrics,
    };
  }

  // Rule 5: Strong acoustic win for English even if shared-encoder turbo also voted Arabic.
  if (enIsClean && logprobDiff !== null && logprobDiff >= 0.18) {
    return {
      winner: 'en',
      candidate: enCandidate,
      reason: 'en_strong_acoustic_override',
      borderlineForCoherence: false,
      arMetrics,
      enMetrics,
      turboMetrics,
    };
  }

  const borderlineForCoherence =
    enIsClean && logprobDiff !== null && logprobDiff >= 0.0 && logprobDiff < 0.18;

  return {
    winner: 'ar',
    candidate: arCandidate,
    reason: 'keep_ar',
    borderlineForCoherence,
    arMetrics,
    enMetrics,
    turboMetrics,
  };
}

function roundMetric(v) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null;
}

function countWords(text) {
  const s = String(text || '').trim();
  return s ? s.split(/\s+/u).length : 0;
}

async function writeDiagLog(diagLogPath, entry) {
  if (!diagLogPath) return;
  try {
    const dir = path.dirname(diagLogPath);
    await fs.promises.mkdir(dir, { recursive: true });
    let lines = [];
    try {
      const existing = await fs.promises.readFile(diagLogPath, 'utf8');
      lines = existing.split(/\r?\n/).filter(Boolean);
    } catch {}
    lines.push(JSON.stringify(entry));
    if (lines.length > DIAG_LOG_MAX_LINES) {
      lines = lines.slice(-DIAG_LOG_MAX_LINES);
    }
    await fs.promises.writeFile(diagLogPath, `${lines.join('\n')}\n`, 'utf8');
  } catch {
    // Logging must never break dictation.
  }
}

async function judgeBorderlineCoherence({
  apiKey,
  arText,
  enText,
  fetchImpl = global.fetch,
} = {}) {
  const ar = String(arText || '').trim();
  const en = String(enText || '').trim();
  if (!apiKey || !ar || !en) return null;

  try {
    const res = await fetchImpl('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: COHERENCE_JUDGE_MODEL,
        temperature: 0,
        reasoning_effort: 'low',
        max_completion_tokens: 160,
        messages: [
          { role: 'system', content: COHERENCE_JUDGE_PROMPT },
          { role: 'user', content: `Arabic: ${ar}\nEnglish: ${en}` },
        ],
      }),
      signal: AbortSignal.timeout(4500),
    });

    if (!res || !res.ok) return null;
    const rawBody = await res.text();
    const json = JSON.parse(rawBody);
    const content = json && json.choices && json.choices[0] && json.choices[0].message
      ? json.choices[0].message.content
      : null;
    if (typeof content !== 'string') return null;
    const upper = content.trim().toUpperCase();
    if (!upper || /^EN\s*\/\s*AR$/u.test(upper)) return null;
    if (upper === 'EN' || /^EN\b/u.test(upper)) return 'EN';
    if (upper === 'AR' || /^AR\b/u.test(upper)) return 'AR';
    return null;
  } catch {
    return null;
  }
}

async function safeCallGroqWhisper(args) {
  try {
    return await callGroqWhisper(args);
  } catch (err) {
    return { ok: false, rawBody: String(err && err.message ? err.message : err), status: 0 };
  }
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
  diagLogPath = null,
}) {
  const startMs = Date.now();
  const wavBytes = await fsImpl.readFile(parsed.filePath);
  const fileName = path.basename(parsed.filePath) || 'audio.wav';
  const plan = buildWhisperPlan(cfg, dict, parsed);
  const dictHint = sanitizeDictHint(dict);
  const enDictHint = sanitizeDictHint(dict, 280, { excludeArabic: true });

  const shouldLog = Boolean(diagLogPath && (cfg?.lang === LANG_AR_EN || cfg?.lang === LANG_AR || plan.isBilingual));
  const emitDiag = async ({
    pass1,
    pass1Metrics,
    verifyRan,
    enMetrics,
    turboVote,
    turboMetrics,
    coherenceJudge = null,
    winner,
    reason,
  }) => {
    if (!shouldLog) return;
    await writeDiagLog(diagLogPath, {
      ts: new Date().toISOString(),
      langSetting: (cfg && cfg.lang) || 'auto',
      pass1: {
        language: (pass1 && pass1.language) || '',
        avgLogprob: roundMetric(pass1Metrics && pass1Metrics.avgLogprob),
        maxCompression: roundMetric(pass1Metrics && pass1Metrics.maxCompressionRatio),
        noSpeechMax: roundMetric(pass1Metrics && pass1Metrics.maxNoSpeechProb),
        hasArabic: hasArabic(pass1 && pass1.text),
        hasLatin: hasLatin(pass1 && pass1.text),
        words: countWords(pass1 && pass1.text),
        preview: String((pass1 && pass1.text) || '').slice(0, 40),
      },
      verify: {
        ran: Boolean(verifyRan),
        enLogprob: roundMetric(enMetrics && enMetrics.avgLogprob),
        turboLang: turboVote && turboVote.ok ? turboVote.language || '' : '',
        turboHasArabic: turboVote && turboVote.ok ? hasArabic(turboVote.text) : false,
        turboLogprob: roundMetric(turboMetrics && turboMetrics.avgLogprob),
        coherenceJudge: coherenceJudge ?? null,
      },
      winner,
      reason,
      elapsedMs: Date.now() - startMs,
    });
  };

  const maybeRunCoherenceJudge = async (decision, enCandidate) => {
    if (!decision || !decision.borderlineForCoherence) {
      return { decision, coherenceJudge: null };
    }
    const arText = decision.candidate && decision.candidate.ok ? String(decision.candidate.text || '').trim() : '';
    const enText = enCandidate && enCandidate.ok ? String(enCandidate.text || '').trim() : '';
    if (countWords(arText) < 3 || countWords(enText) < 3) {
      return { decision, coherenceJudge: null };
    }
    const verdict = await judgeBorderlineCoherence({
      apiKey: parsed.apiKey,
      arText,
      enText,
      fetchImpl,
    });
    if (verdict === 'EN') {
      return {
        decision: {
          ...decision,
          winner: 'en',
          candidate: enCandidate,
          reason: 'coherence_judge_en',
          borderlineForCoherence: false,
        },
        coherenceJudge: 'EN',
      };
    }
    return { decision, coherenceJudge: verdict };
  };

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
    await emitDiag({
      pass1: result,
      pass1Metrics: null,
      verifyRan: false,
      enMetrics: null,
      turboVote: null,
      turboMetrics: null,
      winner: 'error',
      reason: `pass1_http_${result.status || 0}`,
    });
    return { stdout: result.rawBody, stderr: `HTTP ${result.status}`, code: 1 };
  }

  const pass1 = result;
  const pass1Metrics = computeSpeechMetrics(pass1.segments);

  // Stage 1: Bilingual ar-en mode (two-way verification & 3-signal arbiter).
  if (plan.isBilingual && plan.language === null) {
    if (!pass1.text) {
      await emitDiag({ pass1, pass1Metrics, verifyRan: false, enMetrics: null, turboVote: null, turboMetrics: null, winner: 'empty', reason: 'empty_pass1' });
      return { stdout: '', stderr: '', code: 0 };
    }

    if (pass1Metrics.allSilent || isLikelySilenceHallucination(pass1.text, pass1.segments)) {
      await emitDiag({ pass1, pass1Metrics, verifyRan: false, enMetrics: null, turboVote: null, turboMetrics: null, winner: 'empty', reason: 'silence_hallucination' });
      return { stdout: '', stderr: '', code: 0 };
    }

    const p1HasAr = hasArabic(pass1.text);
    const p1IsEn = isEnglishLabel(pass1.language);
    const p1IsAr = isArabicLabel(pass1.language);

    // Case A: Pass 1 detected English with no Arabic letters — fast path (1 Groq call).
    if (p1IsEn && !p1HasAr) {
      let chosen = pass1;
      let reason = 'pass1_en_fast_path';
      if (plan.prompt && isLikelyPromptHallucination(chosen.text, plan.prompt, chosen.segments)) {
        const retryClean = await safeCallGroqWhisper({
          apiKey: parsed.apiKey,
          wavBytes,
          fileName,
          model: plan.model,
          language: plan.language,
          prompt: '',
          fetchImpl,
        });
        if (retryClean.ok) {
          chosen = retryClean;
          reason = 'pass1_en_prompt_retry';
        }
      }
      const outText = isLikelySilenceHallucination(chosen.text, chosen.segments)
        ? ''
        : applyUnicodeDict(chosen.text, dict).trim();
      await emitDiag({ pass1, pass1Metrics, verifyRan: false, enMetrics: null, turboVote: null, turboMetrics: null, winner: outText ? 'en' : 'empty', reason });
      return { stdout: outText, stderr: '', code: 0 };
    }

    // Case B: Pass 1 detected a 3rd language (neither Arabic nor English).
    if (!p1IsEn && !p1IsAr) {
      // Preserve genuine multi-word mixed Arabic+Latin speech when Whisper mislabels the recording tag,
      // unless it contains Urdu/Persian-specific letters, subtitle credits, or low confidence.
      const p1ScriptCounts = countScriptWords(pass1.text);
      if (
        p1ScriptCounts.arabicWords >= 2 &&
        p1ScriptCounts.latinWords >= 2 &&
        !hasUrduPersianScript(pass1.text) &&
        !hasArabicSubtitleHallucination(pass1.text) &&
        (pass1Metrics.avgLogprob === null || pass1Metrics.avgLogprob > -0.55)
      ) {
        const cleaned = stripSubtitleCreditTail(pass1.text);
        await emitDiag({
          pass1,
          pass1Metrics,
          verifyRan: false,
          enMetrics: null,
          turboVote: null,
          turboMetrics: null,
          winner: 'pass1',
          reason: 'pass1_mixed_preserved',
        });
        return { stdout: applyUnicodeDict(cleaned, dict).trim(), stderr: '', code: 0 };
      }

      const [enCandidate, arCandidate, turboVote] = await Promise.all([
        safeCallGroqWhisper({
          apiKey: parsed.apiKey,
          wavBytes,
          fileName,
          model: WHISPER_MODEL_BILINGUAL,
          language: 'en',
          prompt: enDictHint,
          fetchImpl,
        }),
        safeCallGroqWhisper({
          apiKey: parsed.apiKey,
          wavBytes,
          fileName,
          model: WHISPER_MODEL_BILINGUAL,
          language: LANG_AR,
          prompt: dictHint,
          fetchImpl,
        }),
        safeCallGroqWhisper({
          apiKey: parsed.apiKey,
          wavBytes,
          fileName,
          model: WHISPER_MODEL_DEFAULT,
          language: null,
          prompt: '',
          fetchImpl,
        }),
      ]);

      if (!enCandidate.ok && !arCandidate.ok) {
        const fallbackText = applyUnicodeDict(stripSubtitleCreditTail(pass1.text), dict).trim();
        await emitDiag({
          pass1,
          pass1Metrics,
          verifyRan: true,
          enMetrics: null,
          turboVote,
          turboMetrics: turboVote.ok ? computeSpeechMetrics(turboVote.segments) : null,
          winner: 'pass1',
          reason: 'retry_failed_keep_pass1',
        });
        return { stdout: fallbackText, stderr: '', code: 0 };
      }

      const baseDecision = chooseBilingualCandidate({ arCandidate, enCandidate, turboVote });
      const { decision, coherenceJudge } = await maybeRunCoherenceJudge(baseDecision, enCandidate);
      const chosen = decision.candidate && decision.candidate.ok ? decision.candidate : pass1;
      let chosenText = String(chosen.text || '').trim();
      if (decision.winner === 'ar') {
        chosenText = stripSubtitleCreditTail(chosenText);
      }
      if (isLikelySilenceHallucination(chosenText, chosen.segments)) {
        chosenText = '';
      }
      await emitDiag({
        pass1,
        pass1Metrics,
        verifyRan: true,
        enMetrics: decision.enMetrics,
        turboVote,
        turboMetrics: decision.turboMetrics,
        coherenceJudge,
        winner: chosenText ? decision.winner : 'empty',
        reason: coherenceJudge === 'EN' ? 'coherence_judge_en' : `3rd_lang_${decision.reason}`,
      });
      return { stdout: applyUnicodeDict(chosenText, dict).trim(), stderr: '', code: 0 };
    }

    // Case C: Pass 1 detected Arabic OR text contains Arabic letters (even with 1-2 Latin acronyms).
    // Always verify in parallel with forced-en large-v3 + prompt-free turbo vote.
    const [enCandidate, turboVote] = await Promise.all([
      safeCallGroqWhisper({
        apiKey: parsed.apiKey,
        wavBytes,
        fileName,
        model: WHISPER_MODEL_BILINGUAL,
        language: 'en',
        prompt: enDictHint,
        fetchImpl,
      }),
      safeCallGroqWhisper({
        apiKey: parsed.apiKey,
        wavBytes,
        fileName,
        model: WHISPER_MODEL_DEFAULT,
        language: null,
        prompt: '',
        fetchImpl,
      }),
    ]);

    const baseDecision = chooseBilingualCandidate({ arCandidate: pass1, enCandidate, turboVote });
    const { decision, coherenceJudge } = await maybeRunCoherenceJudge(baseDecision, enCandidate);
    const chosen = decision.candidate && decision.candidate.ok ? decision.candidate : pass1;
    let chosenText = String(chosen.text || '').trim();
    if (decision.winner === 'ar') {
      chosenText = stripSubtitleCreditTail(chosenText);
    }
    if (isLikelySilenceHallucination(chosenText, chosen.segments)) {
      chosenText = '';
    }
    await emitDiag({
      pass1,
      pass1Metrics,
      verifyRan: true,
      enMetrics: decision.enMetrics,
      turboVote,
      turboMetrics: decision.turboMetrics,
      coherenceJudge,
      winner: chosenText ? decision.winner : 'empty',
      reason: decision.reason,
    });
    return { stdout: applyUnicodeDict(chosenText, dict).trim(), stderr: '', code: 0 };
  }

  // Non-bilingual-auto modes (explicit 'ar', 'auto', 'en', etc.).
  // Guard: If near-silent audio caused Whisper to echo the conditioning prompt, retry without prompt.
  if (
    plan.prompt &&
    isLikelyPromptHallucination(result.text, plan.prompt, result.segments)
  ) {
    const retryClean = await safeCallGroqWhisper({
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

  let outRaw = String(result.text || '').trim();
  if (plan.language === LANG_AR) {
    outRaw = stripSubtitleCreditTail(outRaw);
  }
  const finalText = isLikelySilenceHallucination(outRaw, result.segments)
    ? ''
    : applyUnicodeDict(outRaw, dict).trim();

  await emitDiag({
    pass1,
    pass1Metrics,
    verifyRan: false,
    enMetrics: null,
    turboVote: null,
    turboMetrics: null,
    winner: finalText ? (plan.language || 'auto') : 'empty',
    reason: 'single_mode',
  });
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
  hasLatin,
  hasUrduPersianScript,
  countScriptWords,
  sanitizeDictHint,
  applyUnicodeDict,
  parseGroqTranscriptionCmd,
  parseGroqChatCmd,
  buildWhisperPlan,
  isArabicLabel,
  isEnglishLabel,
  isArabicOrEnglishLabel,
  computeSpeechMetrics,
  hasArabicSubtitleHallucination,
  stripSubtitleCreditTail,
  isLikelySilenceHallucination,
  isLikelyPromptHallucination,
  chooseBilingualCandidate,
  judgeBorderlineCoherence,
  executeGroqTranscription,
  extractDictatedText,
  augmentChatPayload,
  executeGroqChat,
};
