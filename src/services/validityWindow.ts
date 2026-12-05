/**
 * The profile Validity Period, applied to PAID time.
 *
 * The window opens at the TOP-UP, not at the first login: "3 days validity"
 * means unused paid minutes have to be used within 3 days of the purchase, and
 * every top-up restarts the clock. A profile with `validity_period = 0` never
 * expires anything, and an account without a purchase stamp is untouched, so
 * enabling this never retroactively deletes time that was already bought.
 *
 * Lives in its own module because it is read from every money/session path
 * (credit, pause, resume, restore, expiry sweep) and `timeCredit` <-> `deviceSessions`
 * already import each other - a third hop would make that cycle real.
 */

export interface PaidWindowStatus {
  /** The profile asked for a window and the purchase stamp is readable. */
  applicable: boolean;
  /** The window is over: the paid balance is no longer usable. */
  ended: boolean;
  /** `paid_started_at + validity_period`, epoch ms (null when not applicable). */
  deadlineMs: number | null;
}

export function paidWindowStatus(db: any, acct: any, nowMs: number = Date.now()): PaidWindowStatus {
  const none: PaidWindowStatus = { applicable: false, ended: false, deadlineMs: null };
  const stamp = String(acct?.paid_started_at ?? '').trim();
  const profileId = Number(acct?.radius_profile_id) || 0;
  if (!stamp || !profileId) return none;
  const startedMs = new Date(stamp.replace(' ', 'T') + 'Z').getTime();
  if (!Number.isFinite(startedMs)) return none;
  let validitySec = 0;
  try {
    const profile = db.prepare('SELECT validity_period FROM radius_profiles WHERE id = ?').get(profileId) as any;
    validitySec = Math.max(0, Number(profile?.validity_period) || 0);
  } catch {
    return none;
  }
  if (validitySec <= 0) return none;
  const deadlineMs = startedMs + validitySec * 1000;
  return { applicable: true, ended: deadlineMs <= nowMs, deadlineMs };
}

/** `YYYY-MM-DD HH:MM:SS` (UTC), the shape every `expiry_at` in the DB uses. */
export function stampUtc(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
}
