import { join } from 'node:path';
import { collectRomanySources, romanySourceConfig } from './romany-webdav.mjs';
import { romanyStagingReview } from './romany-staging-review.mjs';

const supplier = '6558a449-b4e8-4703-a88e-8278d5ece406';
const prices = ['CODE', 'PRICE_EUR'];
const withMoq = { headers: [...prices, 'MOQ'], moq: 'MOQ' };
const febiGroups = {
  febi: ['FEBI CAR', 'FEBI TRUCK', 'OFF HIGHWAY', '10_FEBI CAR', '15_FEBI TRUCK', '60_OFF HIGHWAY'],
  'blue-print': ['BLUE PRINT', 'BLUE PRINT CAR'],
};
const schaefflerGroups = { luk: ['LUK'], ina: ['INA'], fag: ['FAG'], vitesco: ['VITESCO'] };
const zfGroups = { sachs: ['SACHS'], lemforder: ['LEMFORDER'], zf: ['ZF'] };
const valeoGroups = { valeo: ['VALEO'], fte: ['FTE'], swf: ['SWF'] };

function splitGroup(slug, groups, headers, code = 'CODE', moq) {
  return { headers, code, moq, brandValues: groups[slug], allowedBrands: Object.values(groups).flat() };
}

const febiProfile = slug => splitGroup(slug, febiGroups, ['BG GROUP', 'BRAND', 'MOQ', 'PRICE_EUR'], 'BG GROUP', 'MOQ');
const schaefflerProfile = slug => splitGroup(slug, schaefflerGroups, ['TECDOC NO.', 'BRAND', 'MOQ', 'PRICE_EUR'], 'TECDOC NO.', 'MOQ');
const zfProfile = slug => splitGroup(slug, zfGroups, [...prices, 'BRAND']);
const valeoProfile = slug => splitGroup(slug, valeoGroups, [...prices, 'BRAND', 'MOQ'], 'CODE', 'MOQ');

const recipes = [
  ['ate', 'ATE', 'ATE_2026.xlsx', '4198c4a2-2360-443b-88a8-49f4db99091f',
    { headers: ['CATALOG NUMBER', 'MATERIAL NUMBER', 'PRICE_EUR', 'MINIMUM ORDER QTY'], code: 'CATALOG NUMBER', moq: 'MINIMUM ORDER QTY' }],
  ['bosch', 'Bosch', 'BOSCH_2026.xlsx', '655a268c-273e-485c-badd-73098dbc16bc', withMoq],
  ['corteco', 'Corteco', 'CORTECO_2026.xlsx', '0481b20d-81b5-4044-898e-fa88f597024e', withMoq],
  ['dayco', 'Dayco', 'DAYCO_2026.xlsx', '157564dd-f056-46bd-a69b-8b43f7b82702'],
  ['denso', 'Denso', 'DENSO_2026.xlsx', 'c1f465f8-1e5d-4e3d-a68a-a0f2417fb653', withMoq],
  ['gates', 'Gates', 'GATES_2026.xlsx', 'dfd7a341-2dbc-44cb-bbe9-6e6370caf3bd',
    { headers: ['PRODUCT NR NOU', 'CATALOG CODE', 'MOQ', 'PRICE_EUR'], code: 'CATALOG CODE', moq: 'MOQ' }],
  ['hepu', 'Hepu', 'HEPU_2026.xlsx', '13dab286-084e-45e7-bdb1-d6ed21f46640'],
  ['mahle', 'Mahle', 'MAHLE_2026.xlsx', 'f116493d-87c3-4ba5-a0e9-5738cabf026a', withMoq],
  ['mann', 'Mann', 'MANN_2026.xlsx', '44080acf-95df-47ce-b6ab-3fb66bc00144', { headers: [...prices, 'MANUFACTURER'] }],
  ['nrf', 'NRF', 'NRF_2026.xlsx', 'b68f348f-e263-43ab-b2ce-3e8d9bef953f'],
  ['skf', 'SKF', 'SKF_2026.xlsx', '35c13a66-6944-47b9-a4bf-fe816d81a334'],
  ['febi', 'Febi', 'FEBI BLUEPRINT_2026.xlsx', 'b9c0eaf5-7d2d-44a8-a75d-91ad79139e24', febiProfile('febi')],
  ['blue-print', 'Blue Print', 'FEBI BLUEPRINT_2026.xlsx', 'bef59fb5-da34-42c1-ae88-80baf1a0caa7', febiProfile('blue-print')],
  ['luk', 'LUK', 'Schaeffler Luk Ina Fag Vitesco_2026.xlsx', '38417bdc-ae51-4832-9f90-1bbc268bfe05', schaefflerProfile('luk')],
  ['ina', 'INA', 'Schaeffler Luk Ina Fag Vitesco_2026.xlsx', '2f0edfb2-5597-4bdb-8703-05870b8183b4', schaefflerProfile('ina')],
  ['fag', 'FAG', 'Schaeffler Luk Ina Fag Vitesco_2026.xlsx', '5ebbfed7-b0ba-4d24-beb1-72f6206b0692', schaefflerProfile('fag')],
  ['vitesco', 'Vitesco', 'Schaeffler Luk Ina Fag Vitesco_2026.xlsx', 'b2d5accd-7b87-4efb-8327-6eb5ee6289de', schaefflerProfile('vitesco')],
  ['sachs', 'Sachs', 'SACHS_LEMFORDER_ZF_6-8 WEEKS.xlsx', 'e11cf198-5730-4c9c-a029-abfebe198e51', zfProfile('sachs')],
  ['lemforder', 'Lemforder', 'SACHS_LEMFORDER_ZF_6-8 WEEKS.xlsx', '0e1a9c8c-3ffb-425b-bd9c-e3cf4e461228', zfProfile('lemforder')],
  ['zf', 'ZF', 'SACHS_LEMFORDER_ZF_6-8 WEEKS.xlsx', '226eb4fb-1c42-46f9-9b23-45e05a6864bb', zfProfile('zf')],
  ['valeo', 'Valeo', 'VALEO FTE SWF_2026.xlsx', '6d08a712-620b-4949-8ec4-b205cac5298b', valeoProfile('valeo')],
  ['fte', 'FTE', 'VALEO FTE SWF_2026.xlsx', '291bb543-b1c3-45bc-b809-853d0477ff69', valeoProfile('fte')],
  ['swf', 'SWF', 'VALEO FTE SWF_2026.xlsx', '601f94be-e918-461b-8716-4017e7f06926', valeoProfile('swf')],
];

const args = process.argv.slice(2);
if (args.length === 0 || args.some(slug => !recipes.some(recipe => recipe[0] === slug))) {
  throw Error('Select verified Romany brand slugs for the staging batch.');
}
const config = romanySourceConfig(process.env);
config.directory = join(config.directory, 'brand-review-batch');
const env = { ...process.env, ROMANY_STAGING_REVIEW_ENABLED: '1', ROMANY_AUTOMATIC_IMPACT_ENABLED: '1',
  ROMANY_LIVE_BASELINE_ENABLED: '1', ROMANY_CONFIRMED_FULL_LIST_SHA256: '' };
if (!romanyStagingReview(env)) throw Error('ROMANY_BATCH_STAGING_REQUIRED');
const signal = AbortSignal.timeout(25 * 60_000);
for (const [slug, brand, name, stageBrand, profile] of recipes.filter(recipe => args.includes(recipe[0]))) {
  const [result] = await collectRomanySources(config, { sourceList: [{ slug, brand, name, profile }], signal });
  console.log(JSON.stringify({ stage: 'romany-folder-batch', slug, ...result, published: false }));
  if (!result.candidateRows && result.status !== 'unchanged') continue;
  const review = romanyStagingReview(env, fetch, { reviewTargets: new Map([[slug, { name: brand, supplier, brand: stageBrand }]]), verifyIdentity: true });
  await review(config.directory, signal);
}
