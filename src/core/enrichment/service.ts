import { resolveMx } from 'node:dns/promises';
import axios from 'axios';
import { prisma } from '../../db/client.js';
import { config } from '../../config/env.js';
import { checkEmail, checkPhone } from '../verification/contactCheck.js';
import type { WaterfallEnrichLeadInput, WaterfallEnrichLeadOutput } from '../../mcp/schemas/enrichment.js';
import { cliRegistryLeadersRunner, needsPerson, pickRegistryPerson, registryCountry, type RegistryLeadersRunner, type RegistryPerson } from './registryLeaders.js';
import { assertPublicUrl } from '../security/ssrf.js';

/**
 * The lead's site for the register lookup, or undefined when it is missing or points anywhere non-public.
 * lookacrawler checks the address again before fetching, unless LOOKACRAWLER_ALLOW_LOCAL is set.
 */
async function publicSite(domain?: string): Promise<string | undefined> {
  const raw = domain?.trim();
  if (!raw) return undefined;
  const url = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  try {
    await assertPublicUrl(url);
    return url;
  } catch {
    return undefined;
  }
}

export type EmailStatus = 'VERIFIED' | 'RISKY' | 'INVALID' | 'NOT_FOUND';

export interface EnrichmentLead {
  id: string;
  email: string | null;
  emailStatus: string;
  linkedinUrl?: string | null;
  phone?: string | null;
  firstName?: string;
  lastName?: string | null;
  fullName?: string;
  title?: string;
  companyDomain?: string;
  companyName?: string;
  companyCountry?: string | null;
}

export interface ProviderResult {
  email?: string;
  linkedin_url?: string;
  phone?: string;
  raw_payload?: unknown;
}

export interface EnrichmentProvider {
  name: string;
  credits: number;
  enrich(lead: EnrichmentLead): Promise<ProviderResult | null>;
}

export interface EmailVerifier {
  verify(email: string): Promise<EmailStatus>;
}

interface EnrichmentRepository {
  getLead(id: string): Promise<EnrichmentLead | null>;
  findCachedLead(id: string): Promise<{ email: string; emailStatus: EmailStatus; linkedinUrl?: string | null; phone?: string | null; provider: string } | null>;
  saveResult(input: { leadId: string; companyId?: string; provider: string; costCredits: number; status: string; responsePayload?: unknown }): Promise<void>;
  updateLead(id: string, result: { email?: string; emailStatus: EmailStatus; linkedinUrl?: string; phone?: string }): Promise<void>;
  updateLeadPerson(id: string, person: Omit<RegistryPerson, 'sourceUrl'>): Promise<void>;
}

const mxVerifier: EmailVerifier = {
  async verify(email) {
    const domain = email.split('@')[1];
    if (!domain) return 'INVALID';
    try {
      const records = await resolveMx(domain);
      return records.length > 0 ? 'VERIFIED' : 'RISKY';
    } catch {
      return 'RISKY';
    }
  },
};

const apolloProvider: EnrichmentProvider = {
  name: 'APOLLO',
  credits: 1,
  async enrich(lead) {
    if (!config.APOLLO_API_KEY) return null;
    const response = await axios.post('https://api.apollo.io/api/v1/people/match', {
      first_name: lead.firstName,
      last_name: lead.lastName,
      organization_domain: lead.companyDomain,
      person_titles: lead.title ? [lead.title] : undefined,
    }, { headers: { 'x-api-key': config.APOLLO_API_KEY } });
    const person = response.data?.person;
    return person ? { email: person.email, linkedin_url: person.linkedin_url, phone: person.phone_numbers?.[0]?.sanitized_number, raw_payload: { id: person.id, email: person.email } } : null;
  },
};

const dropcontactProvider: EnrichmentProvider = {
  name: 'DROPCONTACT',
  credits: 1,
  async enrich(lead) {
    if (!config.DROPCONTACT_API_KEY) return null;
    const response = await axios.post('https://api.dropcontact.com/batch', {
      data: [{ first_name: lead.firstName, last_name: lead.lastName, email: lead.email, company: lead.companyDomain, job: lead.title }],
    }, { headers: { 'X-Access-Token': config.DROPCONTACT_API_KEY } });
    const contact = response.data?.data?.[0];
    return contact ? { email: contact.email, linkedin_url: contact.linkedin, phone: contact.phone, raw_payload: { success: response.data?.success } } : null;
  },
};

const unavailableProvider = (name: string): EnrichmentProvider => ({ name, credits: 0, async enrich() { return null; } });

export const defaultVerifier: EmailVerifier = config.ZEROBOUNCE_API_KEY ? {
  async verify(email) {
    const response = await axios.get('https://api.zerobounce.net/v2/validate', { params: { api_key: config.ZEROBOUNCE_API_KEY, email } });
    const status = String(response.data?.status ?? '').toLowerCase();
    if (status === 'valid') return 'VERIFIED';
    if (status === 'invalid') return 'INVALID';
    return 'RISKY';
  },
} : mxVerifier;

const prismaRepository: EnrichmentRepository = {
  async getLead(id) {
    const lead = await prisma.lead.findUnique({ include: { company: true }, where: { id } });
    return lead ? { ...lead, companyDomain: lead.company.domain, companyName: lead.company.name, companyCountry: lead.company.country } : null;
  },
  async findCachedLead(id) {
    const lead = await prisma.lead.findUnique({ where: { id }, select: { email: true, emailStatus: true, linkedinUrl: true, phone: true } });
    if (!lead?.email || lead.emailStatus === 'UNVERIFIED' || lead.emailStatus === 'INVALID' || lead.emailStatus === 'NOT_FOUND') return null;
    return { email: lead.email, emailStatus: lead.emailStatus as EmailStatus, linkedinUrl: lead.linkedinUrl, phone: lead.phone, provider: 'LOCAL_CACHE' };
  },
  async saveResult(input) {
    await prisma.enrichmentLog.create({ data: { leadId: input.leadId, companyId: input.companyId, provider: input.provider, costCredits: input.costCredits, status: input.status, responsePayload: input.responsePayload as any } });
  },
  async updateLead(id, result) {
    await prisma.lead.update({ where: { id }, data: { email: result.email, emailStatus: result.emailStatus, linkedinUrl: result.linkedinUrl, phone: result.phone, status: result.emailStatus === 'VERIFIED' ? 'READY' : undefined } });
  },
  async updateLeadPerson(id, person) {
    await prisma.lead.update({ where: { id }, data: { firstName: person.firstName, lastName: person.lastName, fullName: person.fullName, title: person.title } });
  },
};

export interface WaterfallDependencies {
  getLead?: EnrichmentRepository['getLead'];
  findCachedLead?: EnrichmentRepository['findCachedLead'];
  saveResult?: EnrichmentRepository['saveResult'];
  updateLead?: EnrichmentRepository['updateLead'];
  updateLeadPerson?: EnrichmentRepository['updateLeadPerson'];
  providers?: EnrichmentProvider[];
  verifier?: EmailVerifier;
  /** Register lookup before the providers. Omit to follow REGISTRY_LEADERS_ENABLED; null turns it off. */
  registryLeaders?: RegistryLeadersRunner | null;
}

export class WaterfallEnrichmentService {
  private readonly repository: EnrichmentRepository;
  private readonly providers: EnrichmentProvider[];
  private readonly verifier: EmailVerifier;
  private readonly registryLeaders: RegistryLeadersRunner | null;

  constructor(dependencies: WaterfallDependencies = {}) {
    this.repository = {
      getLead: dependencies.getLead ?? prismaRepository.getLead,
      findCachedLead: dependencies.findCachedLead ?? prismaRepository.findCachedLead,
      saveResult: dependencies.saveResult ?? prismaRepository.saveResult,
      updateLead: dependencies.updateLead ?? prismaRepository.updateLead,
      updateLeadPerson: dependencies.updateLeadPerson ?? prismaRepository.updateLeadPerson,
    };
    this.providers = dependencies.providers ?? [config.APOLLO_API_KEY ? apolloProvider : unavailableProvider('APOLLO'), config.DROPCONTACT_API_KEY ? dropcontactProvider : unavailableProvider('DROPCONTACT')];
    this.verifier = dependencies.verifier ?? defaultVerifier;
    this.registryLeaders = dependencies.registryLeaders !== undefined
      ? dependencies.registryLeaders
      : config.REGISTRY_LEADERS_ENABLED ? cliRegistryLeadersRunner() : null;
  }

  /**
   * When the lead names no real person, ask the official register who runs the company. Only a confirmed
   * record writes the name (and the paid providers then search for that person); every outcome is logged
   * with its source, and a failure never stops the waterfall.
   */
  private async resolvePersonFromRegistry(lead: EnrichmentLead): Promise<void> {
    if (!this.registryLeaders || !lead.companyName || !needsPerson(lead, lead.companyName)) return;
    const country = registryCountry(lead.companyCountry);
    if (country === 'other') return;
    const site = await publicSite(lead.companyDomain);
    try {
      const result = await this.registryLeaders({ name: lead.companyName, country, site });
      const person = pickRegistryPerson(result);
      await this.repository.saveResult({
        leadId: lead.id,
        provider: 'REGISTRY_LEADERS',
        costCredits: 0,
        status: person ? 'FOUND' : result.status === 'ok' ? 'UNCONFIRMED' : result.status.toUpperCase().slice(0, 50),
        responsePayload: {
          status: result.status,
          match: result.match,
          confirmed: result.confirmed,
          company: result.company && { name: result.company.name, number: result.company.number, source_url: result.company.source_url },
          person: person ?? undefined,
          // what the lead held before, so a wrong register match can be undone from the log
          previous: person ? { firstName: lead.firstName, lastName: lead.lastName, fullName: lead.fullName, title: lead.title } : undefined,
          warnings: result.warnings.slice(0, 5),
        },
      });
      if (!person) return;
      const { sourceUrl: _sourceUrl, ...fields } = person;
      await this.repository.updateLeadPerson(lead.id, fields);
      Object.assign(lead, fields);
    } catch (error) {
      // the register step is optional: not even a failed audit write may keep the providers from running
      try {
        await this.repository.saveResult({ leadId: lead.id, provider: 'REGISTRY_LEADERS', costCredits: 0, status: 'FAILED', responsePayload: { error: error instanceof Error ? error.message.slice(0, 500) : String(error) } });
      } catch {
        /* audit write failed too: carry on to the providers */
      }
    }
  }

  async enrichLead(input: WaterfallEnrichLeadInput): Promise<WaterfallEnrichLeadOutput> {
    const lead = await this.repository.getLead(input.lead_id);
    if (!lead) throw new Error(`Lead not found: ${input.lead_id}`);

    if (!input.force_refresh) {
      const cached = await this.repository.findCachedLead(input.lead_id);
      if (cached) {
        return { lead_id: input.lead_id, email: cached.email, email_status: cached.emailStatus, linkedin_url: cached.linkedinUrl ?? undefined, phone: cached.phone ?? undefined, provider_used: cached.provider, credits_consumed: 0 };
      }
    }

    await this.resolvePersonFromRegistry(lead);

    let credits = 0;
    for (const provider of this.providers) {
      credits += provider.credits;
      try {
        const result = await provider.enrich(lead);
        await this.repository.saveResult({ leadId: lead.id, provider: provider.name, costCredits: provider.credits, status: result?.email ? 'FOUND' : 'NOT_FOUND', responsePayload: result });
        if (!result?.email) continue;

        // Fake/placeholder data from a provider never reaches the lead: try the next provider.
        const emailCheck = checkEmail(result.email, lead.companyDomain);
        if (emailCheck.verdict === 'FAKE') {
          await this.repository.saveResult({ leadId: lead.id, provider: 'FAKE_CONTACT_FILTER', costCredits: 0, status: 'REJECTED', responsePayload: { email: result.email, reason: emailCheck.reason } });
          continue;
        }
        const phoneCheck = result.phone ? checkPhone(result.phone) : null;
        if (phoneCheck?.verdict === 'FAKE') result.phone = undefined;

        // A domain that doesn't match the company caps the status at RISKY: it needs corroboration before delivery.
        const verified = await this.verifier.verify(result.email);
        const emailStatus: EmailStatus = emailCheck.verdict === 'DOUBTFUL' && verified === 'VERIFIED' ? 'RISKY' : verified;
        await this.repository.saveResult({ leadId: lead.id, provider: 'SMTP_VALIDATOR', costCredits: 0, status: emailStatus, responsePayload: { email: result.email } });
        if (emailStatus === 'INVALID') continue;

        const output = { lead_id: lead.id, email: result.email, email_status: emailStatus, linkedin_url: result.linkedin_url, phone: result.phone, provider_used: provider.name, credits_consumed: credits };
        await this.repository.updateLead(lead.id, { email: result.email, emailStatus, linkedinUrl: result.linkedin_url, phone: result.phone });
        return output;
      } catch (error) {
        await this.repository.saveResult({ leadId: lead.id, provider: provider.name, costCredits: provider.credits, status: 'FAILED', responsePayload: { error: error instanceof Error ? error.message : String(error) } });
      }
    }

    await this.repository.updateLead(lead.id, { emailStatus: 'NOT_FOUND' });
    return { lead_id: lead.id, email_status: 'NOT_FOUND', provider_used: 'NONE', credits_consumed: credits };
  }
}

export const waterfallEnrichmentService = new WaterfallEnrichmentService();
