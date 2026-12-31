import { SaxesParser } from 'saxes';
import { romanyFolderProfiles, romanyFolderSharedProfiles } from './romany-brand-profiles.mjs';

const dav = 'DAV:';
const maxListingBytes = 2 * 1024 * 1024;
const properties = '<d:propfind xmlns:d="DAV:"><d:prop><d:getlastmodified/></d:prop></d:propfind>';

export function selectRomanyFolderSources(xml, collection, recipes, includeAdditional = false) {
  const parser = new SaxesParser({ xmlns: true });
  const documents = new Map();
  let entry;
  let field;
  function addDocument({ href, modified }) {
    if (!href || !modified) return;
    let target;
    let name;
    try {
      target = new URL(href.trim(), collection);
      if (target.origin !== collection.origin || !target.pathname.startsWith(collection.pathname) ||
          target.search || target.hash || target.username || target.password) return;
      name = decodeURIComponent(target.pathname.slice(collection.pathname.length));
    } catch { return; }
    const sourceModified = Date.parse(modified);
    if (!/^[^/\\\u0000-\u001F]+\.xlsx$/i.test(name) || !Number.isFinite(sourceModified)) return;
    documents.set(name, sourceModified);
  }
  parser.on('opentag', tag => {
    if (tag.uri !== dav) return;
    if (tag.local === 'response') entry = {};
    if (entry && (tag.local === 'href' || tag.local === 'getlastmodified')) {
      field = tag.local === 'href' ? 'href' : 'modified';
      entry[field] = '';
    }
  });
  parser.on('text', text => { if (entry && field) entry[field] += text; });
  parser.on('closetag', tag => {
    if (tag.uri !== dav) return;
    if (tag.local === 'href' || tag.local === 'getlastmodified') field = undefined;
    if (tag.local === 'response' && entry) {
      addDocument(entry);
      entry = undefined;
    }
  });
  parser.write(xml).close();

  const files = [...documents];
  const handled = new Set();
  const known = recipes.flatMap(([slug, brand, expected, , profile]) => {
    const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Recognize annual variants of verified filenames. Do not match promo
    // suffixes, additional directories, or filenames for other layouts.
    const annual = '2026.xlsx';
    const filename = expected.endsWith(annual) ? escape(expected.slice(0, -annual.length)) + '20[0-9]{2}\\.xlsx' : escape(expected);
    const pattern = new RegExp('^' + filename + '$', 'i');
    const candidates = files.filter(([name]) => pattern.test(name));
    for (const [name] of candidates) handled.add(name);
    candidates.sort(([left, a], [right, b]) => b - a ||
      Number(right === expected) - Number(left === expected) || right.localeCompare(left));
    const latest = candidates[0];
    return latest ? [{ slug, brand, name: latest[0], sourceModified: latest[1], profile }] : [];
  });
  if (!includeAdditional) return known;

  const additional = new Map();
  for (const [name, sourceModified] of files) {
    if (handled.has(name)) continue;
    const base = name.slice(0, -5);
    if (/\b(?:promo(?:tion)?|campaigns?|stock|clearance|batteries|offers?|liquidation)\b/i.test(base.replaceAll('_', ' '))) continue;
    const label = base.replaceAll('_', ' ')
      .replace(/\s+OE[ _-]*lead\s*time.*$/i, '')
      .replace(/(?:\s*[- ]\s*)?20\d{2}(?:[-.]\d{2}){0,2}\s*$/i, '')
      .replace(/\s+price\s+lists?$/i, '')
      .trim().normalize('NFKD').replace(/\p{M}/gu, '');
    if (/^nissens$/i.test(label) || /^(?:vw vag audi|mercedes benz).*weeks$/i.test(label.replaceAll('-', ' '))) continue;
    if (!/^[A-Za-z0-9][A-Za-z0-9 &+_-]{0,63}$/.test(label) || !/[A-Za-z]/.test(label)) continue;
    const slug = 'folder-' + label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-$/, '');
    const previous = additional.get(slug);
    if (!previous || previous.sourceModified < sourceModified ||
        (previous.sourceModified === sourceModified && name.localeCompare(previous.name) > 0)) {
      const profile = { discoverColumns: true, ...romanyFolderProfiles.get(slug.slice(7)) };
      additional.set(slug, { slug, brand: profile.sourceBrand ?? label, name, sourceModified, profile });
    }
  }
  const brands = [...additional.values()].flatMap(source => {
    const shared = romanyFolderSharedProfiles.get(source.slug.slice(7));
    if (!shared) return [source];
    const { brands: allowedBrands, codes, alternateCodes, alternateLayout, ...columns } = shared;
    return allowedBrands.map(brand => ({ ...source, slug: 'folder-' + brand.toLowerCase(), brand, shared: true,
      profile: { ...source.profile, ...columns, ...(codes
        ? { code: codes[brand], skipBlankCode: true,
          ...(alternateLayout && { alternateLayout: { ...alternateLayout, code: alternateCodes[brand] } }) }
        : { brandValues: [brand], allowedBrands }) } }));
  });
  const standalone = new Set(additional.keys());
  return [...known, ...brands.filter(source => !source.shared || !standalone.has(source.slug))];
}

export async function discoverRomanyFolderSources(config, recipes, signal, fetchDirectory = fetch, includeAdditional = false) {
  const response = await fetchDirectory(config.collection, {
    method: 'PROPFIND', headers: { authorization: config.authorization, depth: '1', 'content-type': 'application/xml' },
    body: properties, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  });
  if (response.status !== 207 || !response.body) {
    await response.body?.cancel();
    throw Error(`ROMANY_FOLDER_HTTP_${response.status}`);
  }
  let size = 0;
  let xml = '';
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maxListingBytes) throw Error('ROMANY_FOLDER_LISTING_TOO_LARGE');
    xml += decoder.decode(chunk, { stream: true });
  }
  xml += decoder.decode();
  return selectRomanyFolderSources(xml, config.collection, recipes, includeAdditional);
}
