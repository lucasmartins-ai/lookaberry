import { promises as dns } from 'dns';
import type { ChannelId } from '../channels/types.js';
import { detectTimezone } from './smartScheduler.js';
import { checkPhone } from '../verification/contactCheck.js';

/**
 * S10: Lead Enrichment Engine
 *
 * Called before the first send to a lead. Validates contact info,
 * detects timezone, and checks for duplicates.
 *
 * Best-effort: failures in enrichment (e.g. DNS timeout) don't block sending.
 */

export interface EnrichableLead {
  id: string;
  email: string | null;
  emailStatus: string | null;
  phone: string | null;
  phoneStatus: string | null;
  timezone: string | null;
  location: string | null;
}

export interface EnrichedLead {
  lead: EnrichableLead;
  skipped: boolean;
  skipReason?: string;
  /** Updated timezone, if detected */
  detectedTimezone?: string;
  /** Updated email status */
  emailValidation?: 'VALID' | 'INVALID' | 'RISKY';
  /** Updated phone status */
  phoneValidation?: 'VALID' | 'INVALID';
}

export interface EnricherConfig {
  defaultTimezone: string;
  mxLookupTimeoutMs: number;
}

const DEFAULT_CONFIG: EnricherConfig = {
  defaultTimezone: 'America/Sao_Paulo',
  mxLookupTimeoutMs: 3000,
};

// ─── Email validation ───

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/i;
const MX_CACHE_TTL_MS = 5 * 60_000;
const MX_CACHE_MAX_SIZE = 1_000;

interface MxCacheEntry {
  status: 'VALID' | 'INVALID';
  expiresAt: number;
}

const mxCache = new Map<string, MxCacheEntry>();

export function _clearMxCache(): void {
  mxCache.clear();
}

function getCachedMx(domain: string, now: number): 'VALID' | 'INVALID' | undefined {
  const hit = mxCache.get(domain);
  if (!hit) return undefined;
  if (hit.expiresAt <= now) {
    mxCache.delete(domain);
    return undefined;
  }
  return hit.status;
}

function setCachedMx(domain: string, status: 'VALID' | 'INVALID', now: number): void {
  if (mxCache.size >= MX_CACHE_MAX_SIZE && !mxCache.has(domain)) {
    const oldestKey = mxCache.keys().next().value;
    if (oldestKey !== undefined) mxCache.delete(oldestKey);
  }
  mxCache.set(domain, { status, expiresAt: now + MX_CACHE_TTL_MS });
}

/**
 * Basic email validation:
 * 1. Regex format check
 * 2. Bounded-TTL cached DNS MX record lookup with real timeout enforcement
 *
 * Returns 'VALID', 'INVALID', or null if unverified.
 */
async function validateEmail(
  email: string | null,
  config: EnricherConfig,
): Promise<'VALID' | 'INVALID' | null> {
  if (!email) return null;

  if (!EMAIL_REGEX.test(email)) return 'INVALID';

  const domain = email.split('@')[1]?.toLowerCase();
  if (!domain) return 'INVALID';

  const now = Date.now();
  const cached = getCachedMx(domain, now);
  if (cached) return cached;

  // DNS MX lookup with enforced timeout and guaranteed timer cleanup
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const addresses = await Promise.race([
      dns.resolveMx(domain),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('MX lookup timed out')), config.mxLookupTimeoutMs);
        timeout.unref?.();
      }),
    ]);

    const status: 'VALID' | 'INVALID' = addresses.length === 0 ? 'INVALID' : 'VALID';
    setCachedMx(domain, status, Date.now());
    return status;
  } catch {
    // DNS failure (no MX records, timeout, etc.) — don't block, just leave unverified
    return null;
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

// ─── Phone validation ───

/** Format + fake-number check (repeated/sequential digits, unknown DDD) shared with the lead gate. */
function validatePhone(phone: string | null): 'VALID' | 'INVALID' | null {
  if (!phone) return null;
  return checkPhone(phone).verdict === 'FAKE' ? 'INVALID' : 'VALID';
}

// ─── Duplicate detection ───

interface PrismaLike {
  outreachMessage: {
    findFirst: (args: {
      where: Record<string, unknown>;
      orderBy: Record<string, string>;
    }) => Promise<unknown | null>;
  };
}

/**
 * Check if this lead already has a non-failed outreach message
 * for this channel — avoids accidental re-send on re-import.
 */
async function isDuplicateSend(
  leadId: string,
  channelId: ChannelId,
  prisma: PrismaLike,
): Promise<boolean> {
  try {
    const existing = await prisma.outreachMessage.findFirst({
      where: {
        leadId,
        channelId,
        status: { not: 'FAILED' },
      },
      orderBy: { createdAt: 'desc' },
    });
    return existing !== null;
  } catch {
    return false; // Best-effort
  }
}

// ─── Main enricher hook ───

export interface EnricherDeps {
  config?: Partial<EnricherConfig>;
  prisma?: PrismaLike;
}

/**
 * Enrich a lead before sending.
 *
 * This is the main hook called by the dispatcher for every lead.
 * It validates contact info, detects timezone, and checks for duplicates.
 *
 * If the lead's contact is invalid for the target channel, marks it as skipped.
 */
export async function enrichLeadBeforeSend(
  lead: EnrichableLead,
  channel: ChannelId,
  deps: EnricherDeps = {},
): Promise<EnrichedLead> {
  const config: EnricherConfig = { ...DEFAULT_CONFIG, ...deps.config };
  const result: EnrichedLead = { lead, skipped: false };

  // Timezone detection
  if (!lead.timezone) {
    result.detectedTimezone = detectTimezone(
      { timezone: lead.timezone, phone: lead.phone, location: lead.location },
      config.defaultTimezone,
    );
  }

  // Phone validation (sync, only for WhatsApp channel)
  if (channel === 'whatsapp' && lead.phone && lead.phoneStatus !== 'VALID' && lead.phoneStatus !== 'INVALID') {
    const status = validatePhone(lead.phone);
    if (status) result.phoneValidation = status;
  }

  // Fast-path sync rejections before doing any async DNS or DB I/O
  const needsEmailCheck =
    channel === 'email' &&
    Boolean(lead.email) &&
    lead.emailStatus !== 'VALID' &&
    lead.emailStatus !== 'INVALID';

  if (needsEmailCheck && !EMAIL_REGEX.test(lead.email!)) {
    result.emailValidation = 'INVALID';
  }

  if (channel === 'email' && (result.emailValidation === 'INVALID' || lead.emailStatus === 'INVALID')) {
    result.skipped = true;
    result.skipReason = 'SKIPPED_INVALID_CONTACT: email invalid';
    return result;
  }

  if (channel === 'whatsapp' && (result.phoneValidation === 'INVALID' || lead.phoneStatus === 'INVALID')) {
    result.skipped = true;
    result.skipReason = 'SKIPPED_INVALID_CONTACT: phone invalid';
    return result;
  }

  // Run async MX lookup and DB duplicate check concurrently when both apply
  const [emailStatus, isDuplicate] = await Promise.all([
    needsEmailCheck ? validateEmail(lead.email, config) : Promise.resolve(null),
    deps.prisma ? isDuplicateSend(lead.id, channel, deps.prisma) : Promise.resolve(false),
  ]);

  if (emailStatus) result.emailValidation = emailStatus;

  // Preserve precedence: invalid contact reason wins over duplicate
  if (channel === 'email' && result.emailValidation === 'INVALID') {
    result.skipped = true;
    result.skipReason = 'SKIPPED_INVALID_CONTACT: email invalid';
  } else if (isDuplicate) {
    result.skipped = true;
    result.skipReason = 'SKIPPED_DUPLICATE: already sent to this lead on this channel';
  }

  return result;
}