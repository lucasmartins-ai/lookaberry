import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { config } from '../../config/env.js';

/**
 * Who runs the company, from the official register (Companies House, Receita QSA) through
 * `lookacrawler leaders`. Used before the paid providers when a lead names no real person:
 * only a record lookacrawler marks `confirmed` (tied by company number, CNPJ or name + postcode)
 * may write a name onto the lead. Everything else is logged and left alone.
 */

export interface RegistryLeader {
  name: string;
  display_name: string;
  kind: 'person' | 'corporate';
  role: string;
  appointed_on?: string;
  source: string;
  source_url: string;
}

export interface RegistryLeadersResult {
  country?: 'UK' | 'BR';
  status: string;
  confirmed: boolean;
  match?: string;
  company?: { name: string; number: string; status: string; source_url: string };
  leaders: RegistryLeader[];
  warnings: string[];
}

export interface RegistryLeadersQuery {
  name: string;
  country?: 'UK' | 'BR';
  site?: string;
}

export type RegistryLeadersRunner = (query: RegistryLeadersQuery) => Promise<RegistryLeadersResult>;

export interface RegistryPerson {
  firstName: string;
  lastName: string;
  fullName: string;
  title: string;
  sourceUrl: string;
}

const UK = ['UK', 'GB', 'GBR', 'UNITED KINGDOM', 'ENGLAND', 'SCOTLAND', 'WALES', 'NORTHERN IRELAND'];
const BR = ['BR', 'BRA', 'BRAZIL', 'BRASIL'];

/** UK/BR when the register covers the country, 'other' when it does not, undefined when unknown (lookacrawler infers it). */
export function registryCountry(raw?: string | null): 'UK' | 'BR' | 'other' | undefined {
  const country = (raw ?? '').trim().toUpperCase();
  if (!country) return undefined;
  if (UK.includes(country)) return 'UK';
  if (BR.includes(country)) return 'BR';
  return 'other';
}

const PLACEHOLDER = /^(?:unknown|n\/?a|none|contact|contato|team|equipe|reception|recep[cç][aã]o|respons[aá]vel|owner|manager|info|hello|admin|office)$/i;

/** True when the lead already names a person (first and last name, not a placeholder, not the company). */
export function namesRealPerson(lead: { firstName?: string; lastName?: string | null; fullName?: string }, companyName?: string): boolean {
  const first = (lead.firstName ?? '').trim();
  const last = (lead.lastName ?? '').trim();
  if (!first || !last || PLACEHOLDER.test(first) || PLACEHOLDER.test(last)) return false;
  const full = (lead.fullName || `${first} ${last}`).trim().toLowerCase();
  return !companyName || full !== companyName.trim().toLowerCase();
}

/**
 * True only when the lead has no usable name at all: empty, a placeholder, or the company name itself.
 * A real first name without a surname ("Jane") is kept: the register would replace her with the first director.
 */
export function needsPerson(lead: { firstName?: string; lastName?: string | null; fullName?: string }, companyName?: string): boolean {
  if (namesRealPerson(lead, companyName)) return false;
  const first = (lead.firstName ?? '').trim();
  const company = (companyName ?? '').trim().toLowerCase();
  const full = (lead.fullName ?? '').trim().toLowerCase();
  return !first || PLACEHOLDER.test(first) || (!!company && (first.toLowerCase() === company || full === company));
}

/** The first natural person of a confirmed register record, or null. Unconfirmed and site-only names never qualify. */
export function pickRegistryPerson(result: RegistryLeadersResult): RegistryPerson | null {
  if (result.status !== 'ok' || !result.confirmed) return null;
  const leader = result.leaders.find(l => l.kind === 'person');
  const words = leader?.display_name.split(/\s+/).filter(Boolean) ?? [];
  if (!leader || words.length < 2) return null;
  return {
    firstName: words[0].slice(0, 150),
    lastName: words[words.length - 1].slice(0, 150),
    fullName: leader.display_name.slice(0, 300),
    title: leader.role.slice(0, 255),
    sourceUrl: leader.source_url,
  };
}

const run = promisify(execFile);

/** Runs `<LOOKACRAWLER_CLI> leaders "<name>" [--country] [--site]` without a shell and parses its JSON. */
export function cliRegistryLeadersRunner(cli: string = config.LOOKACRAWLER_CLI): RegistryLeadersRunner {
  const [bin, ...prefix] = cli.trim().split(/\s+/);
  return async query => {
    // a name starting with "-", even behind spaces or spaced dashes, would be read as a flag
    const name = query.name.replace(/^[\s-]+/, '').trim();
    if (!name) throw new Error('lookacrawler leaders: empty company name');
    const args = [...prefix, 'leaders', name];
    if (query.country) args.push('--country', query.country);
    if (query.site) args.push('--site', query.site);
    let stdout: string;
    try {
      ({ stdout } = await run(bin, args, { timeout: 90_000, maxBuffer: 2_000_000 }));
    } catch (error) {
      // exit 2 (invalid input, unsupported country) still prints the result; a timeout, a kill or any
      // other failure never yields one, whatever reached stdout
      const failed = error as { stdout?: string; code?: unknown; killed?: boolean; signal?: unknown };
      if (failed.code !== 2 || failed.killed || failed.signal || !failed.stdout?.trim().startsWith('{')) throw error;
      stdout = failed.stdout;
    }
    const parsed = JSON.parse(stdout) as RegistryLeadersResult;
    if (typeof parsed?.status !== 'string' || !Array.isArray(parsed.leaders)) throw new Error('lookacrawler leaders: unexpected output');
    return { ...parsed, warnings: Array.isArray(parsed.warnings) ? parsed.warnings : [] };
  };
}
