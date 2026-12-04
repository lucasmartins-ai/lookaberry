import { describe, expect, it, vi } from 'vitest';
import { WaterfallEnrichmentService, type EnrichmentProvider } from '../../src/core/enrichment/service.js';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cliRegistryLeadersRunner, namesRealPerson, needsPerson, pickRegistryPerson, registryCountry, type RegistryLeadersResult } from '../../src/core/enrichment/registryLeaders.js';

// no DNS in unit tests: every site counts as public unless a test says otherwise
const ssrf = vi.hoisted(() => ({ assertPublicUrl: vi.fn(async (raw: string) => new URL(raw)) }));
vi.mock('../../src/core/security/ssrf.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/core/security/ssrf.js')>()),
  assertPublicUrl: ssrf.assertPublicUrl,
}));

const CH = 'https://find-and-update.company-information.service.gov.uk/company/01234567/officers';

function record(over: Partial<RegistryLeadersResult> = {}): RegistryLeadersResult {
  return {
    country: 'UK',
    status: 'ok',
    confirmed: true,
    match: 'registry_number',
    company: { name: 'ACME WIDGETS LTD', number: '01234567', status: 'active', source_url: CH },
    leaders: [
      { name: 'ACME SECRETARIES LIMITED', display_name: 'ACME SECRETARIES LIMITED', kind: 'corporate', role: 'Corporate Secretary', source: 'companies_house', source_url: CH },
      { name: 'DOE, Jane Mary', display_name: 'Jane Mary Doe', kind: 'person', role: 'Director', source: 'companies_house', source_url: CH },
    ],
    warnings: [],
    ...over,
  };
}

function provider(name: string, result: { email: string } | null): EnrichmentProvider {
  return { name, credits: 1, enrich: vi.fn().mockResolvedValue(result) };
}

const placeholderLead = {
  id: 'lead-1', email: null, emailStatus: 'UNVERIFIED', firstName: 'Acme Widgets', lastName: null, fullName: 'Acme Widgets',
  title: 'Owner', companyName: 'Acme Widgets', companyDomain: 'acmewidgets.co.uk', companyCountry: 'United Kingdom',
};

function service(over: Record<string, unknown>) {
  return new WaterfallEnrichmentService({
    getLead: vi.fn().mockResolvedValue({ ...placeholderLead }),
    findCachedLead: vi.fn().mockResolvedValue(null),
    saveResult: vi.fn(),
    updateLead: vi.fn(),
    updateLeadPerson: vi.fn(),
    providers: [provider('APOLLO', null)],
    verifier: { verify: vi.fn().mockResolvedValue('VERIFIED') },
    ...over,
  });
}

describe('registry leaders helpers', () => {
  it('maps the countries the register covers and leaves the rest out', () => {
    expect(registryCountry('United Kingdom')).toBe('UK');
    expect(registryCountry('br')).toBe('BR');
    expect(registryCountry('Germany')).toBe('other');
    expect(registryCountry(null)).toBeUndefined();
  });

  it('tells a real person from a placeholder or the company name', () => {
    expect(namesRealPerson({ firstName: 'Jane', lastName: 'Doe' }, 'Acme')).toBe(true);
    expect(namesRealPerson({ firstName: 'Acme Widgets', lastName: null, fullName: 'Acme Widgets' }, 'Acme Widgets')).toBe(false);
    expect(namesRealPerson({ firstName: 'Reception', lastName: 'Team' }, 'Acme')).toBe(false);
    expect(namesRealPerson({ firstName: 'Acme', lastName: 'Widgets', fullName: 'Acme Widgets' }, 'Acme Widgets')).toBe(false);
  });

  it('fills only a lead with no usable name; a first name without surname is kept', () => {
    expect(needsPerson({ firstName: 'Acme Widgets', lastName: null, fullName: 'Acme Widgets' }, 'Acme Widgets')).toBe(true);
    expect(needsPerson({ firstName: '', lastName: null }, 'Acme')).toBe(true);
    expect(needsPerson({ firstName: 'Reception', lastName: null }, 'Acme')).toBe(true);
    expect(needsPerson({ firstName: 'Jane', lastName: null, fullName: 'Jane' }, 'Acme')).toBe(false);
    expect(needsPerson({ firstName: 'Jane', lastName: 'Doe' }, 'Acme')).toBe(false);
  });

  it('takes the first natural person of a confirmed record only', () => {
    expect(pickRegistryPerson(record())).toEqual({ firstName: 'Jane', lastName: 'Doe', fullName: 'Jane Mary Doe', title: 'Director', sourceUrl: CH });
    expect(pickRegistryPerson(record({ confirmed: false, match: 'name_only' }))).toBeNull();
    expect(pickRegistryPerson(record({ confirmed: false, match: 'site_only' }))).toBeNull();
    expect(pickRegistryPerson(record({ leaders: record().leaders.slice(0, 1) }))).toBeNull();
    expect(pickRegistryPerson(record({ status: 'unavailable' }))).toBeNull();
  });
});

describe('Waterfall with the register step', () => {
  it('writes a confirmed director onto a placeholder lead before the paid providers, and logs the source', async () => {
    const registryLeaders = vi.fn().mockResolvedValue(record());
    const apollo = provider('APOLLO', null);
    const saveResult = vi.fn();
    const updateLeadPerson = vi.fn();
    await service({ registryLeaders, providers: [apollo], saveResult, updateLeadPerson }).enrichLead({ lead_id: 'lead-1' });

    expect(registryLeaders).toHaveBeenCalledWith({ name: 'Acme Widgets', country: 'UK', site: 'https://acmewidgets.co.uk' });
    expect(updateLeadPerson).toHaveBeenCalledWith('lead-1', { firstName: 'Jane', lastName: 'Doe', fullName: 'Jane Mary Doe', title: 'Director' });
    expect(saveResult).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'REGISTRY_LEADERS', costCredits: 0, status: 'FOUND',
      responsePayload: expect.objectContaining({
        match: 'registry_number',
        company: expect.objectContaining({ number: '01234567', source_url: CH }),
        previous: { firstName: 'Acme Widgets', lastName: null, fullName: 'Acme Widgets', title: 'Owner' },
      }),
    }));
    // the paid provider now searches for the director, not the company name
    expect(apollo.enrich).toHaveBeenCalledWith(expect.objectContaining({ firstName: 'Jane', lastName: 'Doe', title: 'Director' }));
  });

  it('logs an unconfirmed match without touching the lead', async () => {
    const saveResult = vi.fn();
    const updateLeadPerson = vi.fn();
    await service({ registryLeaders: vi.fn().mockResolvedValue(record({ confirmed: false, match: 'name_only' })), saveResult, updateLeadPerson }).enrichLead({ lead_id: 'lead-1' });

    expect(updateLeadPerson).not.toHaveBeenCalled();
    expect(saveResult).toHaveBeenCalledWith(expect.objectContaining({ provider: 'REGISTRY_LEADERS', status: 'UNCONFIRMED' }));
  });

  it('keeps going when the register lookup fails', async () => {
    const saveResult = vi.fn();
    const apollo = provider('APOLLO', null);
    await service({ registryLeaders: vi.fn().mockRejectedValue(new Error('HTTP 429')), saveResult, providers: [apollo] }).enrichLead({ lead_id: 'lead-1' });

    expect(saveResult).toHaveBeenCalledWith(expect.objectContaining({ provider: 'REGISTRY_LEADERS', status: 'FAILED' }));
    expect(apollo.enrich).toHaveBeenCalled();
  });

  it('skips the register when the lead already names a person or the country is not covered', async () => {
    const registryLeaders = vi.fn();
    const named = { ...placeholderLead, firstName: 'John', lastName: 'Smith', fullName: 'John Smith' };
    await service({ registryLeaders, getLead: vi.fn().mockResolvedValue(named) }).enrichLead({ lead_id: 'lead-1' });
    await service({ registryLeaders, getLead: vi.fn().mockResolvedValue({ ...placeholderLead, companyCountry: 'Germany' }) }).enrichLead({ lead_id: 'lead-1' });

    expect(registryLeaders).not.toHaveBeenCalled();
  });

  it('drops a site that points at a non-public address and still asks by name', async () => {
    ssrf.assertPublicUrl.mockRejectedValueOnce(new Error('Blocked non-public address'));
    const registryLeaders = vi.fn().mockResolvedValue(record());
    await service({ registryLeaders, getLead: vi.fn().mockResolvedValue({ ...placeholderLead, companyDomain: '169.254.169.254' }) }).enrichLead({ lead_id: 'lead-1' });

    expect(ssrf.assertPublicUrl).toHaveBeenCalledWith('https://169.254.169.254');
    expect(registryLeaders).toHaveBeenCalledWith({ name: 'Acme Widgets', country: 'UK', site: undefined });
  });

  it('is off unless enabled', async () => {
    const saveResult = vi.fn();
    await service({ saveResult }).enrichLead({ lead_id: 'lead-1' });
    expect(saveResult).not.toHaveBeenCalledWith(expect.objectContaining({ provider: 'REGISTRY_LEADERS' }));
  });
});

describe('Waterfall register step resilience', () => {
  it('still runs the providers when the audit log write fails too', async () => {
    const apollo = provider('APOLLO', null);
    const saveResult = vi.fn().mockImplementation(async (row: { provider: string }) => {
      if (row.provider === 'REGISTRY_LEADERS') throw new Error('db down');
    });
    await service({ registryLeaders: vi.fn().mockResolvedValue(record()), saveResult, providers: [apollo] }).enrichLead({ lead_id: 'lead-1' });
    expect(apollo.enrich).toHaveBeenCalled();
  });
});

describe('lookacrawler CLI runner', () => {
  const dir = mkdtempSync(join(tmpdir(), 'registry-cli-'));
  // a fake CLI: prints a result with the args it got, then exits with the given code
  const fake = (code: number) => {
    const file = join(dir, `cli-${code}.mjs`);
    writeFileSync(file, `process.stdout.write(JSON.stringify({ status: 'ok', confirmed: true, leaders: [], warnings: [], args: process.argv.slice(2) })); process.exit(${code});`);
    return cliRegistryLeadersRunner(`${process.execPath} ${file}`);
  };

  it('passes the query as separate arguments, never through a shell', async () => {
    const out = await fake(0)({ name: '--site=evil; rm -rf ~', country: 'UK', site: 'https://acme.co.uk' }) as RegistryLeadersResult & { args: string[] };
    expect(out.args).toEqual(['leaders', 'site=evil; rm -rf ~', '--country', 'UK', '--site', 'https://acme.co.uk']);
  });

  it('never lets a name become a flag, even behind spaces or spaced dashes', async () => {
    const spaced = await fake(0)({ name: '  --site=http://169.254.169.254/' }) as RegistryLeadersResult & { args: string[] };
    expect(spaced.args).toEqual(['leaders', 'site=http://169.254.169.254/']);
    const dashes = await fake(0)({ name: '- -country=BR Acme' }) as RegistryLeadersResult & { args: string[] };
    expect(dashes.args).toEqual(['leaders', 'country=BR Acme']);
    await expect(fake(0)({ name: ' -- ' })).rejects.toThrow('empty company name');
  });

  it('reads the result of exit 2 and refuses a result from any other failure', async () => {
    await expect(fake(2)({ name: 'Acme' })).resolves.toMatchObject({ status: 'ok' });
    await expect(fake(1)({ name: 'Acme' })).rejects.toThrow();
  });
});
