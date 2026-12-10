import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
 parseWilminkBrandPage, readWilminkHtml, wilminkPageUrl,
} from '../../netlify/functions/_shared/catalog/wilmink-kolbenschmidt.mjs';

const brand = 'Victor Reinz';
const listingUrl = 'https://www.wilminkengineparts.com/en/brands/victor-reinz';
const firstProduct = '/en/gasket-intake-manifold/wg1791327';
const secondProduct = '/en/cylinder-head-bolt-set/wg1242961';
const firstProductAlias = '/en/gasket/wg1791327';
const card = (label, href) => {
 return `<li class="noscript-product-item"><a href="${href}"><span class="product-brand">${label}</span></a></li>`;
};
const pager = href => `<a href="${href}">Page</a>`;

test('Victor Reinz discovery accepts the two source brand labels and observed consecutive pagination', () => {
 const html = [
  card('Reinz', firstProduct),
  card('Victor Reinz', secondProduct),
  card('Victor Reinz', firstProduct),
  card('Victor Reinz', firstProductAlias),
  card('Reinz-compatible', '/en/gasket/wg99'),
  card('Mahle', '/en/gasket/wg100'),
  pager('en/brands/victor-reinz?page=2'),
  pager('en/brands/victor-reinz?page=486'),
  pager('https://different.example/en/brands/victor-reinz?page=487'),
  pager('en/brands/victor-reinz#!page=487&size=12'),
 ].join('');
 const page = parseWilminkBrandPage(html, listingUrl, brand);
 assert.deepEqual(page.urls, [firstProduct, secondProduct, firstProductAlias].map(path => new URL(path, listingUrl).href));
 assert.equal(page.page, 1);
 assert.equal(page.nextUrl, listingUrl+'?page=2');
 assert.equal(page.lastPage, 486);
 assert.match(page.pageFingerprint, /^[a-f0-9]{64}$/);

 const finalHtml = card('Reinz', secondProduct)+pager('en/brands/victor-reinz?page=485');
 assert.equal(parseWilminkBrandPage(finalHtml, listingUrl+'?page=486', brand).nextUrl, null);
});

test('Victor Reinz discovery rejects unclear product identity, missing pages and oversized responses', () => {
 const html = card('Reinz', firstProduct);
 assert.throws(() => parseWilminkBrandPage(card('Victor Reinz Trading', firstProduct), listingUrl, brand), /EMPTY_OR_INVALID/);
 assert.throws(() => parseWilminkBrandPage(card('Reinz', 'https://different.example'+firstProduct), listingUrl, brand), /PRODUCT_URL_INVALID/);
 assert.throws(() => parseWilminkBrandPage(html+pager('en/brands/victor-reinz?page=3'), listingUrl, brand), /NEXT_MISSING/);
 assert.throws(() => parseWilminkBrandPage(html.repeat(49), listingUrl, brand), /EMPTY_OR_INVALID/);
 assert.throws(() => parseWilminkBrandPage('x'.repeat(4*1024*1024+1), listingUrl, brand), /TOO_LARGE/);
 for(const query of ['?page=', '?page=0', '?page=10000', '?page=2&page=3', '?size=48', '#!page=2']){
  assert.throws(() => wilminkPageUrl(listingUrl+query, brand), /PAGE_URL_INVALID/);
 }
 assert.throws(() => wilminkPageUrl('https://different.example/en/brands/victor-reinz', brand), /PAGE_URL_INVALID/);
 assert.throws(() => wilminkPageUrl('https://www.wilminkengineparts.com/en/brands/mahle', brand), /PAGE_URL_INVALID/);
});

test('Victor Reinz listing uses the existing bounded anonymous fetch', async () => {
 const html = card('Reinz', firstProduct);
 const pageUrl = listingUrl+'?page=2';
 const body = await readWilminkHtml(pageUrl, {
  brand,
  wait: async () => {},
  fetchImpl: async (url, options) => {
   assert.equal(url, pageUrl);
   assert.equal(options.redirect, 'manual');
   assert.equal(options.credentials, 'omit');
   return new Response(html, { headers: { 'content-type': 'text/html' } });
  },
 });
 assert.equal(body, html);
 assert.equal(parseWilminkBrandPage(body, pageUrl, brand).page, 2);
 await assert.rejects(readWilminkHtml(pageUrl, {
  brand,
  wait: async () => {},
  fetchImpl: async () => new Response(null, { status: 403 }),
 }), /HTTP_403/);
});
