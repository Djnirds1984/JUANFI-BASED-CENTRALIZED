import { config } from '../config';
import { getDb } from '../database';

/*
 * The operator's switches for the chat responder.
 *
 * The API key can come from two places: GEMINI_API_KEY in .env, or the field on
 * the Settings > AI Support screen. .env wins, so a deployment can pin a key
 * that the panel cannot overwrite, and a shop without shell access can still
 * rotate a key from the browser. Whichever is in use, the key is write-only
 * over the API: the panel is told whether one exists and nothing more than its
 * last four characters, and the key never reaches the model or a chat message.
 *
 * Everything else is per-shop policy, so it belongs in the settings row that the
 * admin edits: whether the responder runs at all, which model, which language,
 * whether it may run self-service fixes, and how many per hour.
 */

export type AiLanguage = 'auto' | 'en' | 'fil';

/** Which key the responder would use right now. */
export type AiKeySource = 'env' | 'panel' | '';

export interface AiSettings {
  enabled: boolean;
  model: string;
  language: AiLanguage;
  autofix: boolean;
  maxFixesPerHour: number;
  /** True when a Gemini key is configured; the key itself is never exposed. */
  keyPresent: boolean;
  /** 'env' when .env supplies it, 'panel' when it was pasted in Settings. */
  keySource: AiKeySource;
  /** Eight dots and the last four characters, for recognising which key is in place. */
  keyHint: string;
}

export const AI_DEFAULTS = {
  enabled: false,
  model: 'gemini-2.5-flash',
  language: 'auto' as AiLanguage,
  autofix: true,
  maxFixesPerHour: 3,
};

export const AI_MAX_FIXES_LIMIT = 20;

/**
 * The key pasted on the settings screen, if any.
 *
 * Read on every use rather than cached: rotating the key in the panel takes
 * effect on the next reply, without a service restart, and a failed read (no
 * table yet, during boot) simply behaves like "no key".
 */
function panelKey(): string {
  try {
    const db = getDb();
    db.prepare('INSERT OR IGNORE INTO system_settings (id) VALUES (1)').run();
    const row = db.prepare('SELECT gemini_api_key FROM system_settings WHERE id = 1').get() as any;
    return String(row?.gemini_api_key || '').trim();
  } catch {
    return '';
  }
}

/** The key the responder will actually send. .env wins over the panel. */
export function geminiApiKey(): string {
  return String(config.geminiApiKey || '').trim() || panelKey();
}

export function geminiKeySource(): AiKeySource {
  if (String(config.geminiApiKey || '').trim()) return 'env';
  return panelKey() ? 'panel' : '';
}

/**
 * Enough of the key for the operator to recognise it, useless to a screenshot.
 */
function maskKey(key: string): string {
  if (!key) return '';
  return key.length <= 4 ? '\u2022\u2022\u2022\u2022' : `\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022${key.slice(-4)}`;
}

export function geminiKeyHint(): string {
  return maskKey(geminiApiKey());
}

/**
 * Key text as pasted, or '' when it cannot be a key.
 *
 * A Gemini key is a long url-safe token. Anything holding spaces, quotes or a
 * newline is a paste accident - a whole line from .env, a copy of a curl
 * command - and is rejected at the door instead of stored and debugged later.
 */
export function normalizeApiKey(value: unknown): string {
  const key = String(value ?? '').trim();
  return /^[A-Za-z0-9_.-]{20,200}$/.test(key) ? key : '';
}

function pickLanguage(value: unknown): AiLanguage {
  const text = String(value ?? '').trim().toLowerCase();
  return text === 'en' || text === 'fil' ? (text as AiLanguage) : 'auto';
}

export function getAiSettings(): AiSettings {
  let row: any = null;
  try {
    const db = getDb();
    db.prepare('INSERT OR IGNORE INTO system_settings (id) VALUES (1)').run();
    row = db.prepare(
      `SELECT ai_support_enabled, ai_support_model, ai_support_language,
              ai_support_autofix, ai_support_max_fixes_per_hour
       FROM system_settings WHERE id = 1`,
    ).get() as any;
  } catch {
    row = null;
  }

  const maxFixes = parseInt(String(row?.ai_support_max_fixes_per_hour ?? ''), 10);
  const key = geminiApiKey();
  const fromEnv = !!String(config.geminiApiKey || '').trim();
  return {
    enabled: Number(row?.ai_support_enabled ?? 0) === 1,
    model: String(row?.ai_support_model || '').trim() || config.geminiModel || AI_DEFAULTS.model,
    language: pickLanguage(row?.ai_support_language),
    autofix: Number(row?.ai_support_autofix ?? 1) === 1,
    maxFixesPerHour: Number.isFinite(maxFixes) && maxFixes > 0
      ? Math.min(AI_MAX_FIXES_LIMIT, maxFixes)
      : AI_DEFAULTS.maxFixesPerHour,
    keyPresent: !!key,
    keySource: fromEnv ? 'env' : key ? 'panel' : '',
    keyHint: maskKey(key),
  };
}

/**
 * Can the responder answer at all?
 *
 * Three independent gates: the operator turned it on, a key exists, and the
 * deployment did not force it off in .env (AI_SUPPORT_ENABLED=0 keeps a shop
 * offline with no panel edit, which is what a "stop talking to customers now"
 * switch needs to be).
 */
export function aiIsAvailable(): boolean {
  if (!config.aiSupportEnabled) return false;
  if (!geminiApiKey()) return false;
  return getAiSettings().enabled;
}

/** Model name as the REST endpoint wants it (a full `models/...` id is fine). */
export function geminiModelPath(model: string): string {
  const name = String(model || '').trim() || AI_DEFAULTS.model;
  return name.indexOf('models/') === 0 ? name : `models/${name}`;
}
