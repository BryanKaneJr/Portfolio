import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { markdownToHtml } from './markdown';

/**
 * Builds the invite site (site/src → site/dist; docs/invite-links.md): the
 * landing page, the invite page for https://<domain>/invite/CODE, and the two
 * files that let the phone open BrainScroll for those links instead of the
 * page (iOS Universal Links, Android App Links), plus the privacy policy
 * (rendered from docs/privacy-policy.md) and the account-deletion page both
 * stores require. Nothing secret goes in: an Apple Team ID and a signing
 * certificate's SHA-256 fingerprint are public. The operator's name, address
 * and contact email come from the host's environment, never from the repo.
 * For search engines and AI assistants it adds robots.txt (from site/src),
 * sitemap.xml and a canonical link on every public page, the home page's
 * structured data (JSON-LD), llms.txt (from site/src) and a real 404 page.
 */

/** Where the site lives. invite.brainscroll.app serves the same pages, so each names this one as canonical. */
export const SITE_ORIGIN = 'https://brainscroll.app';

/** Pages that aren't for search: the invite page (one per code) and the not-found page. */
const UNLISTED = new Set(['invite.html', '404.html']);
export interface SiteConfig {
  /** Apple Developer Team ID (10 characters), for apple-app-site-association. */
  appleTeamId?: string;
  /** SHA-256 fingerprints of the Android app signing certificate(s), for assetlinks.json. */
  androidSha256?: string[];
  appStoreUrl?: string;
  playStoreUrl?: string;
  /** Who runs BrainScroll, for the privacy policy (a company or a person's name). */
  operator?: string;
  /** Postal address for the privacy policy. */
  address?: string;
  /** Where privacy and deletion requests go. */
  contactEmail?: string;
  /** The policy's effective date, as written (e.g. "October 10, 2026"). */
  effectiveDate?: string;
  /** The app's bundle id / package name (app.json). */
  bundleId: string;
}

export function siteConfigFromEnv(env: NodeJS.ProcessEnv, bundleId: string): SiteConfig {
  return {
    bundleId,
    appleTeamId: env.APPLE_TEAM_ID || undefined,
    androidSha256: (env.ANDROID_CERT_SHA256 ?? '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean),
    appStoreUrl: env.APP_STORE_URL || undefined,
    playStoreUrl: env.PLAY_STORE_URL || undefined,
    operator: env.SITE_OPERATOR || undefined,
    address: env.SITE_ADDRESS || undefined,
    contactEmail: env.SITE_CONTACT_EMAIL || undefined,
    effectiveDate: env.SITE_EFFECTIVE_DATE || undefined,
  };
}

/** Problems that would stop the links verifying; the site still builds without them, as plain pages. */
export function siteWarnings(c: SiteConfig): string[] {
  const w: string[] = [];
  if (!c.appleTeamId) w.push('APPLE_TEAM_ID is not set: iPhones will show the page instead of opening the app.');
  else if (!/^[A-Z0-9]{10}$/.test(c.appleTeamId)) w.push(`APPLE_TEAM_ID "${c.appleTeamId}" should be 10 letters and digits.`);
  if (!c.androidSha256?.length) w.push('ANDROID_CERT_SHA256 is not set: Android phones will show the page instead of opening the app.');
  for (const f of c.androidSha256 ?? []) if (!/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(f)) w.push(`ANDROID_CERT_SHA256 "${f}" should be 32 hex pairs joined by colons.`);
  for (const [k, v] of [['APP_STORE_URL', c.appStoreUrl], ['PLAY_STORE_URL', c.playStoreUrl]] as const)
    if (v && !/^https:\/\//.test(v)) w.push(`${k} should start with https://.`);
  for (const [k, v] of [['SITE_OPERATOR', c.operator], ['SITE_ADDRESS', c.address], ['SITE_CONTACT_EMAIL', c.contactEmail], ['SITE_EFFECTIVE_DATE', c.effectiveDate]] as const)
    if (!v) w.push(`${k} is not set: the privacy policy shows "[not set]" there. Both stores need a complete policy.`);
  if (c.contactEmail && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(c.contactEmail)) w.push(`SITE_CONTACT_EMAIL "${c.contactEmail}" doesn't look like an email address.`);
  return w;
}

export function appleAppSiteAssociation(c: SiteConfig) {
  const appID = `${c.appleTeamId}.${c.bundleId}`;
  // `components` for iOS 13+, `appID` and `paths` for older versions.
  return { applinks: { apps: [], details: [{ appIDs: [appID], appID, components: [{ '/': '/invite/*' }], paths: ['/invite/*'] }] } };
}

export function assetLinks(c: SiteConfig) {
  return [{ relation: ['delegate_permission/common.handle_all_urls'], target: { namespace: 'android_app', package_name: c.bundleId, sha256_cert_fingerprints: c.androidSha256 ?? [] } }];
}

const escapeAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

const live = (url?: string) => /^https:\/\//.test(url ?? '');

/**
 * Shows each store badge whose link is set and the right "coming soon" note, in the HTML itself, so search
 * engines and phones without JavaScript see the App Store badge (it used to be switched on by a script).
 * data-store="apple|play" is a badge; data-soon="all" shows with no store, "play" (Android coming soon)
 * with only the App Store, "apple" with only Google Play.
 */
export function showStores(html: string, c: Pick<SiteConfig, 'appStoreUrl' | 'playStoreUrl'>): string {
  const on = { apple: live(c.appStoreUrl), play: live(c.playStoreUrl) } as Record<string, boolean>;
  const shown = (kind: string, k: string) =>
    kind === 'store' ? !!on[k] : k === 'all' ? !on.apple && !on.play : !!on[k === 'play' ? 'apple' : 'play'] && !on[k];
  return html.replace(/<(a|p)\b([^>]*?) data-(store|soon)="(\w+)"([^>]*)>/g, (_m, tag: string, before: string, kind: string, k: string, after: string) => {
    const attrs = `${before} data-${kind}="${k}"${after}`.replace(/ hidden(?= |$)/g, '');
    return `<${tag}${attrs}${shown(kind, k) ? '' : ' hidden'}>`;
  });
}

/**
 * The home page's structured data: who makes BrainScroll (by its own name, never the operator's), the site and the
 * app, described as the page describes it (its meta description). The organization's profiles are its store
 * listings; add its social accounts to sameAs when it has them.
 */
export function jsonLd(c: Pick<SiteConfig, 'appStoreUrl' | 'playStoreUrl'>, description: string): string {
  const stores = [c.appStoreUrl, c.playStoreUrl].filter((u): u is string => live(u));
  const os = [live(c.appStoreUrl) && 'iOS', live(c.playStoreUrl) && 'Android'].filter(Boolean).join(', ');
  const org = { '@id': `${SITE_ORIGIN}/#organization` };
  const app = {
    '@type': 'MobileApplication',
    '@id': `${SITE_ORIGIN}/#app`,
    name: 'BrainScroll',
    url: `${SITE_ORIGIN}/`,
    description,
    applicationCategory: 'EducationalApplication',
    ...(os ? { operatingSystem: os } : {}),
    image: `${SITE_ORIGIN}/og.png`,
    // Free to download; Unlimited is an optional subscription inside the app.
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
    publisher: org,
    ...(stores.length ? { installUrl: stores[0], sameAs: stores } : {}),
  };
  const organization = {
    '@type': 'Organization',
    ...org,
    name: 'BrainScroll',
    url: `${SITE_ORIGIN}/`,
    logo: `${SITE_ORIGIN}/apple-touch-icon.png`,
    ...(stores.length ? { sameAs: stores } : {}),
  };
  const website = { '@type': 'WebSite', '@id': `${SITE_ORIGIN}/#website`, url: `${SITE_ORIGIN}/`, name: 'BrainScroll', publisher: org };
  const data = { '@context': 'https://schema.org', '@graph': [organization, website, app] };
  return `<script type="application/ld+json">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>`;
}

/** A page's address from its file: index.html is /, fat-bat/privacy.html is /fat-bat/privacy. */
export const pagePath = (file: string) => '/' + file.replace(/\\/g, '/').replace(/(^|\/)index\.html$/, '$1').replace(/\.html$/, '');

export function sitemap(paths: string[]): string {
  const urls = [...paths].sort((a, b) => (a === '/' ? -1 : b === '/' ? 1 : a.localeCompare(b))).map((p) => `  <url><loc>${SITE_ORIGIN}${p}</loc></url>`);
  return ['<?xml version="1.0" encoding="UTF-8"?>', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">', ...urls, '</urlset>', ''].join('\n');
}

/** The published policy: the doc without its editor's note, its title without "(draft)". */
export function policyHtml(policyMarkdown: string): string {
  return markdownToHtml(policyMarkdown.replace(/^# (.*?) \(draft\)$/m, '# $1'));
}

export function buildSite(srcDir: string, outDir: string, c: SiteConfig, policyMarkdown = ''): string[] {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const notSet = '[not set]';
  // Cloudflare's email obfuscation would swap the address for "[email protected]" and a decoding script,
  // which the pages' script-src blocks, so the address never showed (owner, 2026-10-09). These comments opt it out.
  const email = c.contactEmail ? `<!--email_off--><a href="mailto:${escapeAttr(c.contactEmail)}">${escapeAttr(c.contactEmail)}</a><!--/email_off-->` : notSet;
  const fill = (html: string) =>
    html
      .replaceAll('{{POLICY}}', policyHtml(policyMarkdown))
      .replaceAll('{{APP_STORE_URL}}', escapeAttr(c.appStoreUrl ?? ''))
      .replaceAll('{{PLAY_STORE_URL}}', escapeAttr(c.playStoreUrl ?? ''))
      .replaceAll('{{OPERATOR}}', c.operator ? escapeAttr(c.operator) : notSet)
      .replaceAll('{{ADDRESS}}', c.address ? escapeAttr(c.address) : notSet)
      .replaceAll('{{EFFECTIVE_DATE}}', c.effectiveDate ? escapeAttr(c.effectiveDate) : notSet)
      .replaceAll('{{CONTACT_EMAIL}}', email);
  // Each stylesheet link carries a hash of the file (/home.css?v=1a2b3c4d5e), so a changed stylesheet is a new
  // address. Cloudflare lets browsers keep CSS for 4 hours: on 2026-12-19 the redesigned pages showed with the old
  // stylesheet in browsers that had visited earlier that day.
  const stampCss = (html: string) =>
    html.replace(/href="\/([\w-]+\.css)"/g, (link, file: string) => {
      const path = join(srcDir, file);
      return existsSync(path) ? `href="/${file}?v=${createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 10)}"` : link;
    });
  const listed: string[] = [];
  const page = (html: string, rel: string) => {
    let out = showStores(fill(stampCss(html)), c);
    if (out.includes('{{JSON_LD}}')) {
      const description = /<meta name="description" content="([^"]*)">/.exec(out)?.[1]?.replace(/&amp;/g, '&') ?? '';
      out = out.replace('{{JSON_LD}}', jsonLd(c, description));
    }
    if (UNLISTED.has(rel)) return out;
    listed.push(pagePath(rel));
    return out.replace('</head>', `  <link rel="canonical" href="${SITE_ORIGIN}${pagePath(rel)}">\n</head>`);
  };
  // Pages in folders too (fat-bat/privacy.html is served at /fat-bat/privacy), so every page gets its details.
  // llms.txt (plain Markdown) gets the store link and the contact email as plain text.
  const copy = (from: string, to: string, rel = '') => {
    mkdirSync(to, { recursive: true });
    for (const f of readdirSync(from)) {
      if (statSync(join(from, f)).isDirectory()) copy(join(from, f), join(to, f), `${rel}${f}/`);
      else if (f.endsWith('.html')) writeFileSync(join(to, f), page(readFileSync(join(from, f), 'utf8'), rel + f));
      else if (f === 'llms.txt') writeFileSync(join(to, f), fill(readFileSync(join(from, f), 'utf8').replaceAll('{{CONTACT_EMAIL}}', c.contactEmail ?? notSet)).replace(/&amp;/g, '&'));
      else cpSync(join(from, f), join(to, f));
    }
  };
  copy(srcDir, outDir);
  writeFileSync(join(outDir, 'sitemap.xml'), sitemap(listed));
  const wk = join(outDir, '.well-known');
  mkdirSync(wk, { recursive: true });
  const written = ['index.html', 'invite.html', 'privacy.html', 'delete-account.html', '404.html', 'robots.txt', 'sitemap.xml', 'llms.txt'];
  if (c.appleTeamId) {
    // No file extension, served as JSON (_headers), and never behind a redirect.
    writeFileSync(join(wk, 'apple-app-site-association'), JSON.stringify(appleAppSiteAssociation(c), null, 2) + '\n');
    written.push('.well-known/apple-app-site-association');
  }
  if (c.androidSha256?.length) {
    writeFileSync(join(wk, 'assetlinks.json'), JSON.stringify(assetLinks(c), null, 2) + '\n');
    written.push('.well-known/assetlinks.json');
  }
  // Cloudflare Pages and Netlify read these two: every /invite/CODE serves the invite page.
  // The rewrite names the page without ".html": Cloudflare answers a rewrite to /invite.html with a 308 to
  // /invite, which dropped the code from the address and showed every invite as incomplete (2026-10-09).
  writeFileSync(join(outDir, '_redirects'), '/invite/*  /invite  200\n');
  writeFileSync(
    join(outDir, '_headers'),
    [
      '/.well-known/apple-app-site-association',
      '  Content-Type: application/json',
      '/*',
      '  Strict-Transport-Security: max-age=31536000; includeSubDomains',
      '  X-Content-Type-Options: nosniff',
      '  Referrer-Policy: no-referrer',
      "  Content-Security-Policy: default-src 'self'; script-src 'unsafe-inline'; style-src 'self'; img-src 'self'",
      '',
    ].join('\n'),
  );
  return written;
}
