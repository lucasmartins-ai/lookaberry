import { Prisma } from '@prisma/client';
import { prisma } from '../../db/client.js';
import { evaluate } from './engine.js';
import { HASH_EMBEDDING_MODEL } from '../icp/embeddings.js';
import { applyChannelPriors, getChannelPriors } from '../learning/service.js';
import type { DecisionContext, EvaluateOpportunityInput, EvaluateOpportunityOutput, NormalizedDecisionSignal, DecisionEvidence } from './types.js';

function signalRowToDecisionSignal(row: {
  id: string;
  signal_type: string;
  source: string;
  title: string;
  summary: string;
  observed_at: Date;
  expires_at: Date;
  is_active: boolean;
  intent_weight: number;
  confidence: number;
  source_quality: number;
  evidence_classification: string;
  deduplication_key: string | null;
}): NormalizedDecisionSignal {
  return {
    signalId: row.id,
    signalType: row.signal_type,
    source: row.source,
    title: row.title,
    summary: row.summary,
    observedAt: row.observed_at,
    expiresAt: row.expires_at,
    isActive: row.is_active,
    intentWeight: Number(row.intent_weight),
    confidence: Number(row.confidence),
    sourceQuality: Number(row.source_quality),
    evidenceClassification: row.evidence_classification as NormalizedDecisionSignal['evidenceClassification'],
    deduplicationKey: row.deduplication_key,
  };
}

function evidenceRowToDecisionEvidence(row: {
  id: string;
  evidence_type: string;
  classification: string;
  source_url: string | null;
  observed_at: Date;
  confidence: number;
}): DecisionEvidence {
  return {
    evidenceId: row.id,
    evidenceType: row.evidence_type,
    classification: row.classification as DecisionEvidence['classification'],
    sourceUrl: row.source_url,
    observedAt: row.observed_at,
    confidence: Number(row.confidence),
  };
}

export class DecisionService {
  async evaluateOpportunity(input: EvaluateOpportunityInput): Promise<EvaluateOpportunityOutput> {
    const profile = await prisma.icpProfile.findUnique({
      where: { id: input.icp_id },
      select: { id: true },
    });
    if (!profile) throw new Error(`ICP profile not found: ${input.icp_id}`);

    const minWeight = input.min_weight ?? 50;
    const now = new Date();
    const evaluated: DecisionContext[] = [];

    if (input.lead_id) {
      const ctx = await this.buildLeadContext(input.lead_id, profile.id, now, minWeight);
      if (ctx) evaluated.push(ctx);
    } else if (input.company_id) {
      const ctx = await this.buildCompanyContext(input.company_id, profile.id, now, minWeight);
      if (ctx) evaluated.push(ctx);
    } else {
      const contexts = await this.buildAllLeadsContext(profile.id, now, minWeight);
      evaluated.push(...contexts);
    }

    // Phase 2: reorder channels by what has actually converted for this segment.
    const scored = await Promise.all(evaluated.map(async ctx => {
      const score = evaluate(ctx, now);
      if (!ctx.segment) return score;
      try {
        return applyChannelPriors(score, await getChannelPriors(ctx.segment), ctx.segment);
      } catch (err) {
        console.warn('[Decision] channel priors unavailable:', err instanceof Error ? err.message : String(err));
        return score;
      }
    }));

    return {
      evaluated: scored,
      evaluated_at: now.toISOString(),
      total_candidates: evaluated.length,
    };
  }

  private async fetchSignals(companyId: string, minWeight: number): Promise<NormalizedDecisionSignal[]> {
    const rows = await prisma.$queryRaw<Array<{
      id: string;
      signal_type: string;
      source: string;
      title: string;
      summary: string;
      observed_at: Date;
      expires_at: Date;
      is_active: boolean;
      intent_weight: number;
      confidence: number;
      source_quality: number;
      evidence_classification: string;
      deduplication_key: string | null;
    }>>(Prisma.sql`
      SELECT s.id, s.signal_type, s.source, s.title, s.summary,
             s.observed_at, s.expires_at, s.is_active,
             s.intent_weight::float, s.confidence::float, s.source_quality::float,
             s.evidence_classification::text, s.deduplication_key
      FROM intent_signals s
      WHERE s.company_id = ${companyId}::uuid
        AND s.is_active = TRUE
        AND s.expires_at > NOW()
        AND s.intent_weight >= ${minWeight}
      ORDER BY s.intent_weight DESC, s.observed_at DESC
    `);

    return rows.map(signalRowToDecisionSignal);
  }

  private async fetchEvidence(companyId: string): Promise<DecisionEvidence[]> {
    const rows = await prisma.$queryRaw<Array<{
      id: string;
      evidence_type: string;
      classification: string;
      source_url: string | null;
      observed_at: Date;
      confidence: number;
    }>>(Prisma.sql`
      SELECT e.id, e.evidence_type, e.classification::text,
             e.source_url, e.observed_at, e.confidence::float
      FROM company_evidence e
      WHERE e.company_id = ${companyId}::uuid
        AND (e.expires_at IS NULL OR e.expires_at > NOW())
      ORDER BY e.observed_at DESC
      LIMIT 20
    `);

    return rows.map(evidenceRowToDecisionEvidence);
  }

  /**
   * Cosine similarity only when both vectors come from the same semantic model; otherwise fall back
   * to the explicit companies.icp_fit_score (0-100). Comparing hash or mixed-model vectors is noise.
   * With a positive centroid (lookalike of converted companies), the closer of the two counts.
   */
  private async fetchIcpFit(companyId: string, icpId: string): Promise<number> {
    const rows = await prisma.$queryRaw<Array<{ icp_fit: number }>>(Prisma.sql`
      SELECT
        ROUND((CASE
          WHEN c.embedding IS NOT NULL AND p.embedding IS NOT NULL
               AND c.embedding_model = p.embedding_model
               AND c.embedding_model <> ${HASH_EMBEDDING_MODEL}
            THEN GREATEST(0, LEAST(100, GREATEST(
              (1 - (c.embedding <=> p.embedding)),
              COALESCE(1 - (c.embedding <=> p.positive_centroid), 0)
            ) * 100))
          ELSE COALESCE(c.icp_fit_score, 0)
        END)::numeric, 2)::float / 100.0 AS icp_fit
      FROM companies c
      CROSS JOIN icp_profiles p
      WHERE c.id = ${companyId}::uuid AND p.id = ${icpId}::uuid
    `);

    return Number(rows[0]?.icp_fit ?? 0);
  }

  private async buildLeadContext(
    leadId: string,
    icpId: string,
    now: Date,
    minWeight: number,
  ): Promise<DecisionContext | null> {
    const lead = await prisma.lead.findUnique({
      where: { id: leadId },
      select: { id: true, companyId: true, firstName: true, title: true, seniority: true, company: { select: { name: true, industry: true } } },
    });

    if (!lead) throw new Error(`Lead not found: ${leadId}`);

    const [signals, evidence, icpFit] = await Promise.all([
      this.fetchSignals(lead.companyId, minWeight ?? 50),
      this.fetchEvidence(lead.companyId),
      this.fetchIcpFit(lead.companyId, icpId),
    ]);

    return {
      leadId: lead.id,
      companyId: lead.companyId,
      companyName: lead.company.name,
      segment: lead.company.industry ?? undefined,
      icpFit,
      leadFirstName: lead.firstName ?? undefined,
      leadTitle: lead.title,
      leadSeniority: lead.seniority ?? undefined,
      signals,
      evidence,
    };
  }

  private async buildCompanyContext(
    companyId: string,
    icpId: string,
    now: Date,
    minWeight: number,
  ): Promise<DecisionContext | null> {
    const company = await prisma.company.findUnique({
      where: { id: companyId },
      select: { name: true, industry: true },
    });

    if (!company) throw new Error(`Company not found: ${companyId}`);

    const [signals, evidence, icpFit] = await Promise.all([
      this.fetchSignals(companyId, minWeight ?? 50),
      this.fetchEvidence(companyId),
      this.fetchIcpFit(companyId, icpId),
    ]);

    return {
      companyId,
      companyName: company.name,
      segment: company.industry ?? undefined,
      icpFit,
      signals,
      evidence,
    };
  }

  private async fetchSignalsBatch(
    companyIds: string[],
    minWeight: number,
  ): Promise<Map<string, NormalizedDecisionSignal[]>> {
    const map = new Map<string, NormalizedDecisionSignal[]>();
    if (companyIds.length === 0) return map;
    const idList = Prisma.join(companyIds.map(id => Prisma.sql`${id}::uuid`));
    const rows = await prisma.$queryRaw<Array<{
      id: string;
      company_id: string;
      signal_type: string;
      source: string;
      title: string;
      summary: string;
      observed_at: Date;
      expires_at: Date;
      is_active: boolean;
      intent_weight: number;
      confidence: number;
      source_quality: number;
      evidence_classification: string;
      deduplication_key: string | null;
    }>>(Prisma.sql`
      SELECT s.id, s.company_id, s.signal_type, s.source, s.title, s.summary,
             s.observed_at, s.expires_at, s.is_active,
             s.intent_weight::float, s.confidence::float, s.source_quality::float,
             s.evidence_classification::text, s.deduplication_key
      FROM intent_signals s
      WHERE s.company_id IN (${idList})
        AND s.is_active = TRUE
        AND s.expires_at > NOW()
        AND s.intent_weight >= ${minWeight}
      ORDER BY s.company_id, s.intent_weight DESC, s.observed_at DESC
    `);

    for (const row of rows) {
      let bucket = map.get(row.company_id);
      if (!bucket) {
        bucket = [];
        map.set(row.company_id, bucket);
      }
      bucket.push(signalRowToDecisionSignal(row));
    }
    return map;
  }

  private async fetchEvidenceBatch(
    companyIds: string[],
  ): Promise<Map<string, DecisionEvidence[]>> {
    const map = new Map<string, DecisionEvidence[]>();
    if (companyIds.length === 0) return map;
    const idList = Prisma.join(companyIds.map(id => Prisma.sql`${id}::uuid`));
    const rows = await prisma.$queryRaw<Array<{
      id: string;
      company_id: string;
      evidence_type: string;
      classification: string;
      source_url: string | null;
      observed_at: Date;
      confidence: number;
    }>>(Prisma.sql`
      SELECT sub.id, sub.company_id, sub.evidence_type, sub.classification,
             sub.source_url, sub.observed_at, sub.confidence
      FROM (
        SELECT e.id, e.company_id, e.evidence_type, e.classification::text AS classification,
               e.source_url, e.observed_at, e.confidence::float AS confidence,
               ROW_NUMBER() OVER (PARTITION BY e.company_id ORDER BY e.observed_at DESC) AS rn
        FROM company_evidence e
        WHERE e.company_id IN (${idList})
          AND (e.expires_at IS NULL OR e.expires_at > NOW())
      ) sub
      WHERE sub.rn <= 20
      ORDER BY sub.company_id, sub.observed_at DESC
    `);

    for (const row of rows) {
      let bucket = map.get(row.company_id);
      if (!bucket) {
        bucket = [];
        map.set(row.company_id, bucket);
      }
      bucket.push(evidenceRowToDecisionEvidence(row));
    }
    return map;
  }

  private async fetchIcpFitBatch(
    companyIds: string[],
    icpId: string,
  ): Promise<Map<string, number>> {
    const map = new Map<string, number>();
    if (companyIds.length === 0) return map;
    const idList = Prisma.join(companyIds.map(id => Prisma.sql`${id}::uuid`));
    const rows = await prisma.$queryRaw<Array<{ company_id: string; icp_fit: number }>>(Prisma.sql`
      SELECT
        c.id AS company_id,
        ROUND((CASE
          WHEN c.embedding IS NOT NULL AND p.embedding IS NOT NULL
               AND c.embedding_model = p.embedding_model
               AND c.embedding_model <> ${HASH_EMBEDDING_MODEL}
            THEN GREATEST(0, LEAST(100, GREATEST(
              (1 - (c.embedding <=> p.embedding)),
              COALESCE(1 - (c.embedding <=> p.positive_centroid), 0)
            ) * 100))
          ELSE COALESCE(c.icp_fit_score, 0)
        END)::numeric, 2)::float / 100.0 AS icp_fit
      FROM companies c
      CROSS JOIN icp_profiles p
      WHERE c.id IN (${idList}) AND p.id = ${icpId}::uuid
    `);

    for (const row of rows) {
      map.set(row.company_id, Number(row.icp_fit ?? 0));
    }
    return map;
  }

  private async buildAllLeadsContext(
    icpId: string,
    now: Date,
    minWeight: number,
  ): Promise<DecisionContext[]> {
    void now;
    const leads = await prisma.lead.findMany({
      where: { status: { in: ['DISCOVERED', 'ENRICHED', 'READY'] } },
      select: { id: true, companyId: true, firstName: true, title: true, seniority: true, company: { select: { name: true, id: true, industry: true } } },
      take: 50,
    });

    if (leads.length === 0) return [];

    // Deduplicate companies and fetch signals, evidence, and ICP fit in 3 batched queries (vs 50*3 = 150 N+1 queries).
    // Each batch is fault-isolated: if one batch query fails (e.g. one company has a corrupt pgvector row),
    // only that failed batch falls back per-company with try/catch so valid companies are never dropped.
    const companyIds = [...new Set(leads.map(l => l.companyId))];
    const effectiveMinWeight = minWeight ?? 50;
    const [signalsRes, evidenceRes, icpFitRes] = await Promise.allSettled([
      this.fetchSignalsBatch(companyIds, effectiveMinWeight),
      this.fetchEvidenceBatch(companyIds),
      this.fetchIcpFitBatch(companyIds, icpId),
    ]);

    const failedCompanies = new Set<string>();

    let signalsByCompany: Map<string, NormalizedDecisionSignal[]>;
    if (signalsRes.status === 'fulfilled') {
      signalsByCompany = signalsRes.value;
    } else {
      signalsByCompany = new Map();
      await Promise.all(
        companyIds.map(async companyId => {
          try {
            signalsByCompany.set(companyId, await this.fetchSignals(companyId, effectiveMinWeight));
          } catch {
            failedCompanies.add(companyId);
          }
        }),
      );
    }

    let evidenceByCompany: Map<string, DecisionEvidence[]>;
    if (evidenceRes.status === 'fulfilled') {
      evidenceByCompany = evidenceRes.value;
    } else {
      evidenceByCompany = new Map();
      await Promise.all(
        companyIds.map(async companyId => {
          if (failedCompanies.has(companyId)) return;
          try {
            evidenceByCompany.set(companyId, await this.fetchEvidence(companyId));
          } catch {
            failedCompanies.add(companyId);
          }
        }),
      );
    }

    let icpFitByCompany: Map<string, number>;
    if (icpFitRes.status === 'fulfilled') {
      icpFitByCompany = icpFitRes.value;
    } else {
      icpFitByCompany = new Map();
      await Promise.all(
        companyIds.map(async companyId => {
          if (failedCompanies.has(companyId)) return;
          try {
            icpFitByCompany.set(companyId, await this.fetchIcpFit(companyId, icpId));
          } catch {
            failedCompanies.add(companyId);
          }
        }),
      );
    }

    const contexts: DecisionContext[] = [];
    for (const lead of leads) {
      if (failedCompanies.has(lead.companyId)) continue;
      contexts.push({
        leadId: lead.id,
        companyId: lead.companyId,
        companyName: lead.company.name,
        segment: lead.company.industry ?? undefined,
        icpFit: icpFitByCompany.get(lead.companyId) ?? 0,
        leadFirstName: lead.firstName ?? undefined,
        leadTitle: lead.title,
        leadSeniority: lead.seniority ?? undefined,
        signals: signalsByCompany.get(lead.companyId) ?? [],
        evidence: evidenceByCompany.get(lead.companyId) ?? [],
      });
    }
    return contexts;
  }
}

export const decisionService = new DecisionService();