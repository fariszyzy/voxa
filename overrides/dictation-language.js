'use strict';

const SENTENCES = new Intl.Segmenter('ar', { granularity: 'sentence' });
const VOICE_BREAK = /\[\[N[PL]\]\]/g;
const ARABIC_LETTER = /(?=\p{L})\p{Script=Arabic}/u;
const LATIN_LETTER = /(?=\p{L})\p{Script=Latin}/u;
// Common-script letters include the Arabic elongation mark used in forms like الـ.
const OTHER_LETTER = /(?!\p{Script=Arabic}|\p{Script=Latin}|\p{Script=Common}|\p{Script=Inherited})\p{L}/u;
const TOKEN = /\[\[N[PL]\]\]|[\p{L}\p{M}\p{N}_]+(?:[.'’@:/+#-]+[\p{L}\p{M}\p{N}_]+)*(?:\+\+|#)?/gu;

function classifySentence(text) {
  const arabic = ARABIC_LETTER.test(text);
  const latin = LATIN_LETTER.test(text);
  const other = OTHER_LETTER.test(text);
  const words = (text.match(TOKEN) || []).filter((word) => /\p{L}/u.test(word));

  // A word in either script is enough to preserve it in a mixed sentence. Use
  // two words as evidence for a single-script sentence and preserve shorter ones as-is.
  let kind = 'ambiguous';
  if (!other && arabic && latin) kind = 'mixed';
  else if (!other && (arabic || latin) && words.length >= 2) kind = arabic ? 'arabic' : 'latin';
  return { kind, arabic, latin, other };
}

function classifyDictation(text) {
  const sentences = Array.from(SENTENCES.segment(text.replace(VOICE_BREAK, '\n')), ({ segment }) =>
    classifySentence(segment)
  );
  const arabic = sentences.some((sentence) => sentence.arabic);
  const latin = sentences.some((sentence) => sentence.latin);
  const other = sentences.some((sentence) => sentence.other);
  let kind = 'ambiguous';
  if (!other && arabic && latin) kind = 'mixed';
  else if (!other && sentences.some((sentence) => sentence.kind !== 'ambiguous')) {
    kind = arabic ? 'arabic' : 'latin';
  }
  return { kind, arabic, latin, other, sentences };
}

function formattingTokens(text) {
  // Ignore list markers and sentence punctuation. Keep the words, numbers and
  // explicit voice breaks so a translated or omitted switch triggers the fallback.
  const words = text.normalize('NFC').replace(/^[\t ]*(?:[-*•]|\p{Nd}+[.)])[\t ]+/gmu, '');
  return words.match(TOKEN) || [];
}

function preservesDictation(source, candidate, classification) {
  if (classification.kind === 'mixed') {
    const original = formattingTokens(source);
    const polished = formattingTokens(candidate);
    return original.length === polished.length && original.every((word, index) => {
      // Keep voice breaks and punctuation-bearing identifiers case-sensitive.
      if (/[\[.@:/_+#]/u.test(word)) return word === polished[index];
      return word.toLowerCase() === polished[index].toLowerCase();
    });
  }

  const result = classifyDictation(candidate);
  return !result.other && result.arabic === classification.arabic && result.latin === classification.latin;
}

module.exports = { ARABIC_LETTER, classifyDictation, preservesDictation };
