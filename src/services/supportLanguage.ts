/*
 * Which language the assistant answers in.
 *
 * The operator's setting (auto / fil / en) is the default, but this shop is
 * spoken in Cebuano as often as in Tagalog, and a customer who writes "dili
 * maka-hulog ang barya" must not be answered in a language they did not use.
 * The setting cannot carry that: it is one switch for the whole shop, while
 * the person in front of the machine changes every hour.
 *
 * So the setting stays the fallback, and the customer's own words decide when
 * they are loudly Cebuano. Detection is deliberately conservative - a wrong
 * guess costs more than a Tagalog reply to a Cebuano speaker, who understands
 * it - so one strong marker is enough and faint ones need company.
 */

export type ReplyLanguage = 'auto' | 'fil' | 'ceb' | 'en';
/** A language concrete enough to pick a sentence from the copy table. */
export type CopyLanguage = 'fil' | 'ceb' | 'en';

/** Words that are Cebuano and not Tagalog, or next to it. */
const STRONG_MARKERS = [
  /\bdili\b/i,
  /\bunsa\b/i,
  /\bunsaon\b/i,
  /\bngano(?:ng)?\b/i,
  /\bgihapon\b/i,
  /\bkaayo\b/i,
  /\bpalihug\b/i,
  /\bnimu\b/i,
  /\bnimo\b/i,
  /\bnako\b/i,
  /\bambot\b/i,
  /\bnaay\b/i,
  /\bduol\b/i,
  /\bsulayi\b/i,
  /\bsulayan\b/i,
  /\bpindota\b/i,
  /\bhulata\b/i,
  /\bnadugang\b/i,
  /\bkaron\b/i,
  /\bmaka-?\s?hulog\b/i,
  /\bwa\s+gyud\b/i,
];

/** Words common enough that two of them together are needed. */
const WEAK_MARKERS = [
  /\bug\b/i,
  /\bbai\b/i,
  /\bmigo\b/i,
  /\binday\b/i,
  /\bdong\b/i,
  /\bgud\b/i,
  /\basa\b/i,
  /\bnaa\b/i,
  /\bdinhi\b/i,
  /\bdidto\b/i,
];

/** Does this text read as Cebuano/Visayan rather than Tagalog or English? */
export function looksLikeCebuano(text: string): boolean {
  const value = String(text || '').trim();
  if (!value) return false;
  if (STRONG_MARKERS.some((re) => re.test(value))) return true;
  return WEAK_MARKERS.filter((re) => re.test(value)).length >= 2;
}

/**
 * The language the model is told to answer in.
 *
 * `auto` is left as `auto` so a plain Tagalog or English conversation keeps
 * matching the customer turn by turn; a Cebuano one is pinned, because a model
 * reading "auto" drifts back to Taglish after a message or two.
 */
export function replyLanguage(setting: string, text: string): ReplyLanguage {
  const value = String(setting || 'auto');
  if (value === 'en') return 'en';
  if (looksLikeCebuano(text)) return 'ceb';
  return value === 'fil' ? 'fil' : 'auto';
}

/** The same choice, for the fixed sentences stored in a copy table. */
export function copyLanguage(setting: string, text: string): CopyLanguage {
  const language = replyLanguage(setting, text);
  return language === 'auto' ? 'fil' : language;
}

/** The one numbered rule every prompt starts with. */
export function languageRule(language: ReplyLanguage): string {
  if (language === 'ceb') {
    return '1. Always reply in Cebuano (Bisaya), even if the customer writes in Tagalog or English.';
  }
  if (language === 'fil') {
    return '1. Always reply in Tagalog or Taglish, even if the customer writes in English.';
  }
  if (language === 'en') {
    return '1. Always reply in simple English, even if the customer writes in Tagalog.';
  }
  return '1. Reply in the language the customer used: Cebuano (Bisaya) for Cebuano, Tagalog or Taglish'
    + ' for Tagalog, English for English. Never answer a Cebuano message in Taglish.';
}
