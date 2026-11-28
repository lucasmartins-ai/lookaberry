import { promises as dns } from 'node:dns';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  _resetRustExtractorCache,
  extractCleanMarkdown,
  extractCleanMarkdownAsync,
  extractCleanMarkdownWithRust,
  getTurndownService,
  pruneHtmlNoise,
  resolveRustExtractorBinary,
} from '../../src/core/icp/scraper.js';
import { safeHttpOptions } from '../../src/core/security/ssrf.js';
import { isSuppressed, type SuppressionStore } from '../../src/core/security/suppression.js';
import { _clearMxCache, enrichLeadBeforeSend } from '../../src/core/execution/enricher.js';
import { ScheduleWorker } from '../../src/core/execution/scheduleWorker.js';
import { computeInsights, type LearningEvent } from '../../src/core/learning/service.js';
import { collectAndNormalizeProvider } from '../../src/core/intent/providers/runner.js';
import type { SignalProvider } from '../../src/core/intent/providers/types.js';
import { generateLexicalEmbedding, EMBEDDING_DIMENSION } from '../../src/core/icp/embeddings.js';
import { DecisionService } from '../../src/core/decision/service.js';
import { prisma } from '../../src/db/client.js';

describe('Scraper performance & correctness optimizations', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    _resetRustExtractorCache();
  });

  it('reuses a single stateless TurndownService instance across calls with full parity', () => {
    const first = getTurndownService();
    const second = getTurndownService();
    expect(first).toBe(second);

    const docA = `
      <!DOCTYPE html><html><head><title>Doc A</title></head><body>
        <main><article>
          <h1>First Document</h1>
          <p>Read <a href="https://a.test/docs">Guide A</a> and <a href="javascript:alert(1)">ignore me</a>.</p>
        </article></main>
      </body></html>
    `;
    const docB = `
      <!DOCTYPE html><html><head><title>Doc B</title></head><body>
        <main><article>
          <h1>Second Document</h1>
          <p>Check <a href="https://b.test/api">API B</a> and <a href="https://b.test/empty">   </a>.</p>
        </article></main>
      </body></html>
    `;

    const resA1 = extractCleanMarkdown(docA, 'https://a.test');
    const resB = extractCleanMarkdown(docB, 'https://b.test');
    const resA2 = extractCleanMarkdown(docA, 'https://a.test');

    expect(resA1).toEqual(resA2);
    expect(resA1.markdown).toContain('[Guide A](https://a.test/docs)');
    expect(resA1.markdown).not.toContain('javascript:');
    expect(resB.markdown).toContain('[API B](https://b.test/api)');
    expect(resB.markdown).not.toContain('Guide A');
    expect(resB.markdown).not.toContain('https://b.test/empty');
  });

  it('pruneHtmlNoise removes noise tags, classes, roles, comments, and tracking attributes in one pass', () => {
    const html = `
      <html>
        <head>
          <title>Clean Page</title>
          <script>window.evil = true;</script>
          <style>.x { display: none; }</style>
        </head>
        <body>
          <!-- tracking comment -->
          <header class="site header"><nav><a href="/nav">Nav</a></nav></header>
          <div role="navigation"><a href="/r">Role Nav</a></div>
          <div class="box popup"><p>Cookie Popup</p></div>
          <svg><path d="M0 0h10v10z"/></svg>
          <main id="content" data-track="123" aria-label="main" style="color:red" onclick="boom()" onload="init()">
            <h1>Real Heading</h1>
            <p class="lead" data-p="1">Substantive business paragraph.</p>
          </main>
          <footer><p>Footer Noise</p></footer>
        </body>
      </html>
    `;

    const pruned = pruneHtmlNoise(html);
    expect(pruned).toContain('Real Heading');
    expect(pruned).toContain('Substantive business paragraph.');
    expect(pruned).toContain('id="content"');
    expect(pruned).not.toContain('window.evil');
    expect(pruned).not.toContain('display: none');
    expect(pruned).not.toContain('tracking comment');
    expect(pruned).not.toContain('Role Nav');
    expect(pruned).not.toContain('Cookie Popup');
    expect(pruned).not.toContain('Footer Noise');
    expect(pruned).not.toContain('data-track');
    expect(pruned).not.toContain('aria-label');
    expect(pruned).not.toContain('color:red');
    expect(pruned).not.toContain('onclick');
    expect(pruned).not.toContain('onload');
  });

  it('pruneHtmlNoise preserves content when attributes contain <!-- and cleanly strips nested <svg>', () => {
    const html = `
      <!DOCTYPE html>
      <html>
        <body>
          <div title="<!-- not a comment">Intro</div>
          <svg><svg>in</svg>out</svg>
          <!-- real comment to drop -->
          <main><p>Content</p></main>
        </body>
      </html>
    `;

    const pruned = pruneHtmlNoise(html);
    expect(pruned).toContain('Intro');
    expect(pruned).toContain('<main><p>Content</p></main>');
    expect(pruned).not.toContain('real comment to drop');
    expect(pruned).not.toContain('<svg');
    expect(pruned).not.toContain('in</svg>');
    expect(pruned).not.toContain('>out<');
  });

  it('does NOT auto-execute hardcoded Downloads binary when LOOKACRAWLER_EXTRACT_BIN is unset', () => {
    vi.stubEnv('LOOKACRAWLER_EXTRACT_BIN', '');
    _resetRustExtractorCache();
    expect(resolveRustExtractorBinary()).toBeNull();
  });

  it('gracefully falls back to JS extraction when Rust binary is disabled or missing', async () => {
    vi.stubEnv('LOOKACRAWLER_EXTRACT_BIN', '/nonexistent/path/lookacrawler-extract');
    _resetRustExtractorCache();

    expect(resolveRustExtractorBinary()).toBeNull();
    const html = `
      <!DOCTYPE html><html><head><title>Fallback Co</title></head>
      <body><main><article><h1>Fallback Works</h1><p>Reliable extraction even without native binary.</p></article></main></body></html>
    `;
    expect(await extractCleanMarkdownWithRust(html, 'https://fallback.test')).toBeNull();

    const extracted = await extractCleanMarkdownAsync(html, 'https://fallback.test');
    expect(extracted.title).toBe('Fallback Co');
    expect(extracted.markdown).toContain('Fallback Works');
    expect(extracted.markdown).toContain('Reliable extraction');
  });

  it('uses an explicitly configured Rust binary with stripped env, safe entity decoding, no stderr deadlock, and NUL-URL safety', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lookaberry-scraper-sec-'));
    const mockBin = path.join(tmpDir, 'mock-extractor');
    // Executable node script that writes >64KB to stderr (verifies no pipe deadlock) and prints env keys as markdown
    fs.writeFileSync(
      mockBin,
      `#!${process.execPath}
process.stderr.write('E'.repeat(131072));
process.stdin.resume();
process.stdin.on('end', () => {
  const secretKeys = ['DATABASE_URL', 'API_KEYS', 'WEBHOOK_SECRET', 'ANTHROPIC_API_KEY', 'TOTP_ENCRYPTION_KEY', 'SMTP_PASS'];
  const leaked = secretKeys.filter((k) => Object.prototype.hasOwnProperty.call(process.env, k));
  process.stdout.write('# Extracted\\n\\nLeaked=' + JSON.stringify(leaked) + '\\nLANG=' + (process.env.LANG || '') + '\\n');
});
`,
      { mode: 0o755 },
    );

    try {
      vi.stubEnv('LOOKACRAWLER_EXTRACT_BIN', mockBin);
      vi.stubEnv('DATABASE_URL', 'postgres://secret:pass@db/prod');
      vi.stubEnv('API_KEYS', 'lb_secret_key');
      vi.stubEnv('WEBHOOK_SECRET', 'wh_secret');
      vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-secret');
      vi.stubEnv('TOTP_ENCRYPTION_KEY', 'totp-secret');
      vi.stubEnv('SMTP_PASS', 'smtp-secret');
      _resetRustExtractorCache();

      expect(resolveRustExtractorBinary()).toBe(mockBin);

      // 1. Out-of-range numeric entities must never crash child.on('close') with RangeError
      const htmlWithBadEntities =
        '<!DOCTYPE html><html><head><title>&#99999999; &#x110000; Safe &amp; &#65;</title></head><body><main><p>Body</p></main></body></html>';
      const result = await extractCleanMarkdownWithRust(htmlWithBadEntities, 'https://sec.test');
      expect(result).not.toBeNull();
      expect(result!.title).toBe('&#99999999; &#x110000; Safe & A');
      // 2. Zero secrets leaked into child environment
      expect(result!.markdown).toContain('Leaked=[]');
      expect(result!.markdown).toContain('LANG=C.UTF-8');

      // 3. NUL byte in URL returns null cleanly without TDZ ReferenceError and falls back in async helper
      expect(await extractCleanMarkdownWithRust(htmlWithBadEntities, 'https://sec.test/\0bad')).toBeNull();
      const fallback = await extractCleanMarkdownAsync(
        '<!DOCTYPE html><html><head><title>Safe Fallback</title></head><body><main><p>Fallback body text</p></main></body></html>',
        'https://sec.test/\0bad',
      );
      expect(fallback.markdown).toContain('Fallback body text');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('uses the compiled Rust lookacrawler-extract binary when explicitly configured via LOOKACRAWLER_EXTRACT_BIN', async () => {
    const localRustBin = '/Users/Master/Downloads/lookacrawler/rust-extractor/target/release/lookacrawler-extract';
    if (!fs.existsSync(localRustBin)) return; // Skip cleanly on CI or machines without compiled Rust binary

    vi.stubEnv('LOOKACRAWLER_EXTRACT_BIN', localRustBin);
    _resetRustExtractorCache();

    const html = `
      <!DOCTYPE html><html><head><title>Rust &amp; Fast Co</title><script>var x=1;</script></head>
      <body>
        <nav><a href="/login">Login</a></nav>
        <main><article>
          <h1>Rust Accelerated Scraping</h1>
          <p>LookaCrawler native binary strips boilerplate and converts HTML to Markdown at native speed.</p>
          <p>Zero jsdom overhead when the Rust extractor handles the page.</p>
        </article></main>
        <footer>Copyright 2026</footer>
      </body></html>
    `;

    const rustResult = await extractCleanMarkdownWithRust(html, 'https://rust.test');
    expect(rustResult).not.toBeNull();
    expect(rustResult!.title).toBe('Rust & Fast Co');
    expect(rustResult!.markdown).toContain('Rust Accelerated Scraping');
    expect(rustResult!.markdown).toContain('native speed');
    expect(rustResult!.markdown).not.toContain('var x=1');
    expect(rustResult!.markdown).not.toContain('Copyright 2026');
  });

  it('enables persistent HTTP keep-alive on SSRF-guarded agents', () => {
    expect((safeHttpOptions.httpAgent as unknown as { keepAlive: boolean }).keepAlive).toBe(true);
    expect((safeHttpOptions.httpsAgent as unknown as { keepAlive: boolean }).keepAlive).toBe(true);
  });
});

describe('DecisionService batch fault isolation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('isolates a failing fetchIcpFitBatch without dropping valid leads or re-running healthy batches', async () => {
    const service = new DecisionService();

    vi.spyOn(prisma.lead, 'findMany').mockResolvedValue([
      {
        id: 'lead-good',
        companyId: 'comp-good',
        firstName: 'Alice',
        title: 'VP Sales',
        seniority: 'VP',
        company: { id: 'comp-good', name: 'Good Corp', industry: 'SaaS' },
      },
      {
        id: 'lead-bad',
        companyId: 'comp-bad',
        firstName: 'Bob',
        title: 'CTO',
        seniority: 'C-Level',
        company: { id: 'comp-bad', name: 'Broken Vector Corp', industry: 'SaaS' },
      },
    ] as any);

    const signalsBatchSpy = vi
      .spyOn(service as any, 'fetchSignalsBatch')
      .mockResolvedValue(new Map([['comp-good', []], ['comp-bad', []]]));
    const evidenceBatchSpy = vi
      .spyOn(service as any, 'fetchEvidenceBatch')
      .mockResolvedValue(new Map([['comp-good', []], ['comp-bad', []]]));
    vi.spyOn(service as any, 'fetchIcpFitBatch').mockRejectedValue(new Error('corrupt pgvector row'));

    const singleSignalsSpy = vi.spyOn(service as any, 'fetchSignals');
    const singleEvidenceSpy = vi.spyOn(service as any, 'fetchEvidence');
    const singleIcpFitSpy = vi
      .spyOn(service as any, 'fetchIcpFit')
      .mockImplementation(async (companyId: unknown) => {
        if (companyId === 'comp-bad') throw new Error('corrupt pgvector row');
        return 0.88;
      });

    const contexts = await (service as any).buildAllLeadsContext('icp-1', new Date(), 50);

    expect(signalsBatchSpy).toHaveBeenCalledTimes(1);
    expect(evidenceBatchSpy).toHaveBeenCalledTimes(1);
    expect(singleSignalsSpy).not.toHaveBeenCalled();
    expect(singleEvidenceSpy).not.toHaveBeenCalled();
    expect(singleIcpFitSpy).toHaveBeenCalledTimes(2);
    expect(contexts).toHaveLength(1);
    expect(contexts[0]).toMatchObject({
      leadId: 'lead-good',
      companyId: 'comp-good',
      companyName: 'Good Corp',
      icpFit: 0.88,
    });
  });
});

describe('Suppression deduplication & parallel lookup', () => {
  it('deduplicates overlapping email domain and company domain checks', async () => {
    const findUnique = vi.fn().mockResolvedValue(null);
    const store = {
      globalSuppressionList: { findUnique },
    } as unknown as SuppressionStore;

    const blocked = await isSuppressed(store, 'Ana@Acme.com', 'acme.com', null, null);
    expect(blocked).toBe(false);
    // Only EMAIL:ana@acme.com and DOMAIN:acme.com — NOT a second duplicate DOMAIN:acme.com query
    expect(findUnique).toHaveBeenCalledTimes(2);
  });
});

describe('Enricher MX cache, timeout enforcement, and skip precedence', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    _clearMxCache();
  });

  it('caches DNS MX lookups per domain across leads', async () => {
    const mxSpy = vi.spyOn(dns, 'resolveMx').mockResolvedValue([{ exchange: 'mx.acme.test', priority: 10 }]);

    const leadBase = {
      emailStatus: 'UNVERIFIED',
      phone: null,
      phoneStatus: null,
      timezone: 'America/Sao_Paulo',
      location: null,
    };

    const first = await enrichLeadBeforeSend({ ...leadBase, id: 'l1', email: 'alice@acme.test' }, 'email');
    const second = await enrichLeadBeforeSend({ ...leadBase, id: 'l2', email: 'bob@ACME.TEST' }, 'email');

    expect(first.emailValidation).toBe('VALID');
    expect(second.emailValidation).toBe('VALID');
    expect(mxSpy).toHaveBeenCalledTimes(1);
  });

  it('enforces mxLookupTimeoutMs when DNS hangs', async () => {
    vi.spyOn(dns, 'resolveMx').mockImplementation(() => new Promise(() => undefined));

    const start = performance.now();
    const res = await enrichLeadBeforeSend(
      {
        id: 'l-timeout',
        email: 'user@slow.test',
        emailStatus: 'UNVERIFIED',
        phone: null,
        phoneStatus: null,
        timezone: 'America/Sao_Paulo',
        location: null,
      },
      'email',
      { config: { mxLookupTimeoutMs: 40 } },
    );
    const elapsed = performance.now() - start;

    expect(res.skipped).toBe(false);
    expect(res.emailValidation).toBeUndefined();
    expect(elapsed).toBeLessThan(1000);
  });

  it('preserves invalid-contact precedence over duplicate send when running MX and DB in parallel', async () => {
    vi.spyOn(dns, 'resolveMx').mockResolvedValue([]); // 0 MX records -> INVALID
    const prisma = {
      outreachMessage: {
        findFirst: vi.fn().mockResolvedValue({ id: 'existing-msg' }), // also duplicate
      },
    };

    const res = await enrichLeadBeforeSend(
      {
        id: 'l-both',
        email: 'user@nomx.test',
        emailStatus: 'UNVERIFIED',
        phone: null,
        phoneStatus: null,
        timezone: 'America/Sao_Paulo',
        location: null,
      },
      'email',
      { prisma },
    );

    expect(res.skipped).toBe(true);
    expect(res.skipReason).toBe('SKIPPED_INVALID_CONTACT: email invalid');
  });
});

describe('ScheduleWorker DB limit pushdown', () => {
  it('passes take: batchSize to outreachMessage.findMany', async () => {
    const findManyMessages = vi.fn().mockResolvedValue([]);
    const worker = new ScheduleWorker({
      batchSize: 25,
      prisma: {
        outreachMessage: {
          findMany: findManyMessages,
          updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        },
        outreachSequence: {
          findMany: vi.fn().mockResolvedValue([]),
        },
      },
    });

    const count = await worker.poll();
    expect(count).toBe(0);
    expect(findManyMessages).toHaveBeenCalledWith(
      expect.objectContaining({ take: 25 }),
    );
  });
});

describe('Learning attribution binary search parity', () => {
  it('attributes outcomes to the exact latest send within window even with ties and unsorted inputs', () => {
    const mk = (partial: Partial<LearningEvent> & Pick<LearningEvent, 'eventType' | 'occurredAt'>): LearningEvent => ({
      channel: 'email',
      personHash: null,
      externalLeadId: null,
      segment: 'dental',
      campaign: null,
      variant: null,
      intent: null,
      ...partial,
    });

    const events: LearningEvent[] = [
      // Deliberately out of chronological order
      mk({ eventType: 'REPLIED', occurredAt: new Date('2026-09-10T12:00:00Z'), personHash: 'p1', channel: 'whatsapp', intent: 'INTERESTED' }),
      mk({ eventType: 'SENT', occurredAt: new Date('2026-09-05T10:00:00Z'), personHash: 'p1', channel: 'email' }),
      mk({ eventType: 'SENT', occurredAt: new Date('2026-09-05T10:00:00Z'), personHash: 'p1', channel: 'whatsapp' }), // exact tie timestamp — later index wins
      mk({ eventType: 'SENT', occurredAt: new Date('2026-09-01T10:00:00Z'), personHash: 'p1', channel: 'linkedin' }),
    ];

    const insights = computeInsights(events, 'channel', 1);
    expect(insights.arms.find(a => a.key === 'whatsapp')?.positive).toBe(1);
    expect(insights.arms.find(a => a.key === 'email')?.positive).toBe(0);
    expect(insights.arms.find(a => a.key === 'linkedin')?.positive).toBe(0);
  });
});

describe('Intent provider runner bounded concurrency & determinism', () => {
  it('runs multiple inputs concurrently while preserving exact input order', async () => {
    let active = 0;
    let maxActive = 0;
    const provider: SignalProvider = {
      id: 'concurrent-test',
      type: 'test',
      source: 'TEST',
      cost: 0,
      ttlDays: 7,
      getAvailability: () => ({ status: 'IMPLEMENTED' }),
      async collect(input) {
        active++;
        maxActive = Math.max(maxActive, active);
        // Reverse delay so later inputs finish sooner
        const delayMs = input.company_domain === 'first.test' ? 60 : input.company_domain === 'second.test' ? 30 : 5;
        await new Promise(r => setTimeout(r, delayMs));
        active--;
        return [{
          providerId: 'concurrent-test',
          companyDomain: input.company_domain,
          companyName: input.company_name,
          signalType: 'HIRING',
          source: 'TEST',
          title: `Role at ${input.company_domain}`,
          summary: 'Open role',
          rawData: {},
          cost: 0,
        }];
      },
      normalize(raw) {
        return [{
          providerId: raw.providerId,
          companyDomain: raw.companyDomain,
          companyName: raw.companyName,
          signalType: raw.signalType,
          source: raw.source,
          title: raw.title,
          summary: raw.summary,
          observedAt: new Date('2026-10-01T00:00:00Z'),
          expiresAt: new Date('2026-10-08T00:00:00Z'),
          ttlDays: 7,
          confidence: 1,
          sourceQuality: 1,
          intentWeight: 50,
          evidenceClassification: 'FACT',
          normalizedData: {},
          rawData: {},
          metadata: {},
          cost: 0,
          contentHash: `h-${raw.companyDomain}`,
          deduplicationKey: `d-${raw.companyDomain}`,
        }];
      },
    };

    const result = await collectAndNormalizeProvider(provider, [
      { company_domain: 'first.test', company_name: 'First' },
      { company_domain: 'second.test', company_name: 'Second' },
      { company_domain: 'third.test', company_name: 'Third' },
    ]);

    expect(maxActive).toBeGreaterThan(1);
    expect(result.signals.map(s => s.companyDomain)).toEqual(['first.test', 'second.test', 'third.test']);
  });
});

describe('Lexical embeddings optimization parity', () => {
  it('produces deterministic unit-norm vectors with order-insensitive bigrams', () => {
    const v1 = generateLexicalEmbedding('Clínica odontológica');
    const v2 = generateLexicalEmbedding('Dental clinic');
    expect(v1).toHaveLength(EMBEDDING_DIMENSION);
    expect(v1).toEqual(v2);

    const norm = Math.sqrt(v1.reduce((acc, x) => acc + x * x, 0));
    expect(norm).toBeCloseTo(1.0, 3);
  });
});
