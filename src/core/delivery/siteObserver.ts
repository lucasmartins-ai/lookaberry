import axios from 'axios';
import * as cheerio from 'cheerio';
import { assertPublicUrl, safeHttpOptions } from '../security/ssrf.js';
import { extractContacts } from '../verification/contactCheck.js';
import { companyNumbersIn, postcodeDistrictsIn } from '../verification/companiesHouse.js';

/** What we saw on the company's own site, right now. Every field is an observed FACT, never inferred by an LLM. */
export interface SiteObservation {
  url: string;
  observed_at: string;
  title?: string;
  description?: string;
  https: boolean;
  mobile_viewport: boolean;
  platform?: string;
  whatsapp_link: boolean;
  online_booking: boolean;
  analytics: boolean;
  meta_pixel: boolean;
  ecommerce: boolean;
  socials: string[];
  emails: string[];
  phones: string[];
  /** UK company numbers printed next to a registration keyword (footer/legal text). */
  company_numbers: string[];
  /** UK postcode districts in the page text ("BS8"). */
  postcode_districts: string[];
}

const PLATFORMS: Array<[RegExp, string]> = [
  [/wix\.com|wixstatic/i, 'Wix'], [/wp-content|wordpress/i, 'WordPress'], [/cdn\.shopify|shopify/i, 'Shopify'],
  [/nuvemshop|tiendanube/i, 'Nuvemshop'], [/vtex/i, 'VTEX'], [/squarespace/i, 'Squarespace'], [/webflow/i, 'Webflow'],
  [/lojaintegrada/i, 'Loja Integrada'], [/tray\.com\.br|traycorp/i, 'Tray'], [/_next\/static/i, 'Next.js'],
];

const MAX_HTML_CHARS = 500_000;

function parseHtmlAndContact(raw: string, url: string): { observation: SiteObservation; contactHref?: string } {
  const html = raw.slice(0, MAX_HTML_CHARS);
  const $ = cheerio.load(html);
  const hrefs = $('a[href]').map((_, a) => $(a).attr('href') ?? '').get();
  const links = hrefs.join(' ');
  const contactHref = hrefs.find(h => /contat|contact|fale-conosco/i.test(h));
  const all = `${html} ${links}`;
  const contacts = extractContacts(all);
  const title = $('title').first().text().trim().slice(0, 200) || undefined;
  const description = ($('meta[name="description"]').attr('content') ?? $('meta[property="og:description"]').attr('content'))?.trim().slice(0, 400) || undefined;
  const mobile_viewport = $('meta[name="viewport"]').length > 0;
  // Mutate the single parsed DOM in-place after reading head/links (avoids a second cheerio.load).
  const text = $('body').find('script,style,noscript').remove().end().text().replace(/\s+/g, ' ');
  return {
    contactHref,
    observation: {
      url,
      observed_at: new Date().toISOString(),
      title,
      description,
      https: url.startsWith('https://'),
      mobile_viewport,
      platform: PLATFORMS.find(([re]) => re.test(html))?.[1],
      whatsapp_link: /wa\.me\/|api\.whatsapp\.com|whatsapp:\/\//i.test(all),
      online_booking: /calendly|doctoralia|agendor|simplesagenda|booksy|trinks|agendamento online|agende (online|agora|sua)|book (now|online)|marcar consulta/i.test(all),
      analytics: /googletagmanager|gtag\(|google-analytics|plausible|hotjar|clarity\.ms/i.test(html),
      meta_pixel: /fbq\(|connect\.facebook\.net/i.test(html),
      ecommerce: /add[-_ ]to[-_ ]cart|adicionar ao carrinho|carrinho|checkout|ifood\.com/i.test(all),
      socials: [...new Set((links.match(/https?:\/\/(?:www\.)?(?:instagram|facebook|linkedin|tiktok|youtube)\.com\/[^\s"'?#]+/gi) ?? []).map(s => s.toLowerCase()))].slice(0, 6),
      emails: contacts.emails,
      phones: contacts.phones,
      company_numbers: companyNumbersIn(text),
      postcode_districts: postcodeDistrictsIn(text),
    },
  };
}

export function observeHtml(raw: string, url: string): SiteObservation {
  return parseHtmlAndContact(raw, url).observation;
}

/** Fetches the homepage (and a contact page when linked) through the SSRF guard. Null when the site is unreachable. */
export async function observeSite(domain: string): Promise<SiteObservation | null> {
  const base = domain.startsWith('http') ? domain : `https://${domain}`;
  const get = async (url: string) => {
    await assertPublicUrl(url);
    const res = await axios.get(url, { timeout: 12_000, responseType: 'text', headers: { 'User-Agent': 'LookaBerry-Verifier/1.0', 'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8' }, ...safeHttpOptions });
    return typeof res.data === 'string' ? res.data : '';
  };
  try {
    const html = await get(base);
    const { observation: home, contactHref } = parseHtmlAndContact(html, base);
    if (contactHref) {
      try {
        const contactUrl = new URL(contactHref, base);
        if (contactUrl.hostname === new URL(base).hostname) {
          const extra = observeHtml(await get(contactUrl.toString()), contactUrl.toString());
          home.emails = [...new Set([...home.emails, ...extra.emails])];
          home.phones = [...new Set([...home.phones, ...extra.phones])];
          home.company_numbers = [...new Set([...home.company_numbers, ...extra.company_numbers])];
          home.postcode_districts = [...new Set([...home.postcode_districts, ...extra.postcode_districts])];
        }
      } catch { /* contact page is optional */ }
    }
    return home;
  } catch {
    return null;
  }
}
