export const romanyBatchSupplier = '6558a449-b4e8-4703-a88e-8278d5ece406';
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
const schaefflerProfile = slug => ({
  ...splitGroup(slug, schaefflerGroups, ['TECDOC NO.', 'BRAND', 'MOQ', 'PRICE_EUR'], 'TECDOC NO.', 'MOQ'),
  alternateLayout: { headers: ['TECDOC NO.', 'TECDOC NO.', 'BRAND', 'MOQ', 'PRICE_EUR'],
    code: 0, brand: 2, moq: 3, price: 4 },
});
const zfProfile = slug => {
  const profile = splitGroup(slug, zfGroups, [...prices, 'BRAND']);
  return slug === 'sachs' ? { ...profile, coalesce809: true, archiveRevision: 'without-809' } : profile;
};

export function romanySourceArchive(slug, profile) {
  return profile?.archiveRevision ? `${slug}-${profile.archiveRevision}` : slug;
}
const valeoProfile = slug => splitGroup(slug, valeoGroups, [...prices, 'BRAND', 'MOQ'], 'CODE', 'MOQ');

export const romanyBrandRecipes = [
  ['ate', 'ATE', 'ATE_2026.xlsx', '4198c4a2-2360-443b-88a8-49f4db99091f',
    { headers: ['CATALOG NUMBER', 'MATERIAL NUMBER', 'PRICE_EUR', 'MINIMUM ORDER QTY'], code: 'CATALOG NUMBER', moq: 'MINIMUM ORDER QTY' }],
  ['bosch', 'Bosch', 'BOSCH_2026.xlsx', '655a268c-273e-485c-badd-73098dbc16bc', withMoq],
  ['corteco', 'Corteco', 'CORTECO_2026.xlsx', '0481b20d-81b5-4044-898e-fa88f597024e', {
    ...withMoq, alternateLayout: { headers: ['DGP', 'CODE', 'DESCRIPTION', 'PRICE_EUR', 'MOQ'], code: 1, price: 3, moq: 4 },
  }],
  ['dayco', 'Dayco', 'DAYCO_2026.xlsx', '157564dd-f056-46bd-a69b-8b43f7b82702'],
  ['denso', 'Denso', 'DENSO_2026.xlsx', 'c1f465f8-1e5d-4e3d-a68a-a0f2417fb653', withMoq],
  ['gates', 'Gates', 'GATES_2026.xlsx', 'dfd7a341-2dbc-44cb-bbe9-6e6370caf3bd',
    { headers: ['PRODUCT NR NOU', 'CATALOG CODE', 'MOQ', 'PRICE_EUR'], code: 'CATALOG CODE', moq: 'MOQ' }],
  ['hepu', 'Hepu', 'HEPU_2026.xlsx', '13dab286-084e-45e7-bdb1-d6ed21f46640'],
  ['mahle', 'Mahle', 'MAHLE_2026.xlsx', 'f116493d-87c3-4ba5-a0e9-5738cabf026a', {
    ...withMoq, alternateLayout: { headers: ['CATALOG DESCRIPTION', 'CATALOG DESCRIPTION', 'MOQ', 'PRICE_EUR'],
      code: 0, moq: 2, price: 3 },
  }],
  ['mann', 'Mann', 'MANN_2026.xlsx', '44080acf-95df-47ce-b6ab-3fb66bc00144', {
    headers: [...prices, 'MANUFACTURER'], alternateLayout: { headers: ['MANN-FILTER', ...prices], code: 1, price: 2 },
  }],
  ['nrf', 'NRF', 'NRF_2026.xlsx', 'b68f348f-e263-43ab-b2ce-3e8d9bef953f', {
    alternateLayout: { headers: ['ARTICLE NUMBER', 'ARTICLEGROUP', 'PRICE_EUR'], code: 0, price: 2 },
  }],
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

export const watchedRomanyBrandRecipes = romanyBrandRecipes.filter(([slug]) => !['ate', 'gates', 'hepu'].includes(slug));

// These Romany layouts use EUR per the administrator's confirmation. Keep their price aliases scoped to these layouts.
export const romanyFolderProfiles = new Map([
  ['bmw', { restoreBmwLeadingZeroes: true, archiveRevision: 'leading-zero-codes' }],
  ['continental-air-spring', { headers: ['CODE', 'TECDOC', 'FBETR'], code: 'TECDOC', price: 'FBETR',
    sourceBrand: 'Continental', reportMissingCode: true }],
  ['elring', { headers: ['ELRING REFERENCE', 'CODE', 'PACKING UNIT', 'NET PRICE'],
    code: 'ELRING REFERENCE', price: 'NET PRICE', reportMissingCode: true,
    alternateLayout: { headers: ['ELRING REFERENCE', 'ELRING REFERENCE', 'MOQ', 'PRICE_EUR'], code: 0, price: 3, moq: 2 } }],
  ['nissan', { headers: ['PARTCODE', 'PART-DESCRIPTION', 'PRICE/PC'], code: 'PARTCODE', price: 'PRICE/PC',
    reportMissingCode: true, alternateLayout: { headers: ['PART', 'PRICE_EUR'], code: 0, price: 1, partialReview: true } }],
  ['renault', { headers: ['CODE', 'EXPR1001'], price: 'EXPR1001', reportMissingCode: true }],
  ['hepu-coolant-aditives', { headers: ['HEPU', 'HEPU REF', 'LITER', 'DESCRIPTION', 'PRICE_EUR'], code: 'HEPU REF',
    sourceBrand: 'Hepu', baseline: 'hepu' }],
  ['mercedes-oils-lead-time-3-4-weeks', { headers: ['MATEROM INTERN CODE', 'MB ARTICLE NO', 'PRODUCT NAME', 'PRICE_EUR', 'MOQ'],
    code: 'MB ARTICLE NO', moq: 'MOQ', sourceBrand: 'Mercedes-Benz', baseline: 'mercedes' }],
  ['borgwarner', { headers: ['COD_COMANDA', 'COD_TECDOC', 'MOQ', 'SEGMENT', 'PRICE_EUR'], code: 'COD_TECDOC', moq: 'MOQ' }],
  ['brembo', { headers: ['PART NUMBER', 'CATALOGUE PART NUMBER', 'PRICE_EUR', 'MOQ'], code: 'CATALOGUE PART NUMBER', moq: 'MOQ' }],
  ['castrol-professional', { headers: ['ARTICLE_NUMBER', 'DESCRIPTION', 'PACK', 'PRICE_EUR'], code: 'ARTICLE_NUMBER' }],
  ['bilstein', { alternateLayout: { headers: ['CODE', 'NORMALIZED_CODE', 'DESCRIPTION', 'PRICE_EUR'], code: 0, price: 3 } }],
  ['delphi', { headers: ['PART NUMBER', 'PRICE INFORMATION', 'MOQ', 'PRICE_EUR'], code: 'PART NUMBER', moq: 'MOQ',
    alternateLayout: { headers: ['PART NUMBER', 'CODE', 'MINIMUM ORDER QUANTITY (QTY)', 'PRICE_EUR'],
      code: 0, moq: 2, price: 3 } }],
  ['filtron', { headers: ['PART NO', 'CODE', 'MOQ', 'PRICE_EUR'], moq: 'MOQ',
    alternateLayout: { headers: ['PART NO', 'PART NO', 'FILTER TYPE', 'MOQ', 'PRICE_EUR'], code: 1, price: 4, moq: 3 } }],
  ['hella', { headers: ['CODE', 'MOQ', 'PRICE_EUR', 'NORMALIZED'], moq: 'MOQ',
    alternateLayout: { headers: ['P/N LONG', 'CODE', 'MOQ', 'PRICE_EUR'], code: 0, moq: 2, price: 3 } }],
  ['metzger', { alternateLayout: { headers: ['TECDOC', 'METZGER', 'DESCRIPTION EN', 'MOQ', 'PRICE_EUR'],
    code: 0, moq: 3, price: 4 } }],
  ['liqui-moly', { headers: ['CODE', 'DESCRIPTION', 'CONTENT', 'PACKING UNIT', 'PRICE_EUR'] }],
  ['purflux', { headers: ['CODE', 'MOQ', 'PRICE_EUR', 'PALLET MOQ', 'PALLET PRICE'], moq: 'MOQ' }],
  ['vdo', { headers: ['CATALOG NUMBER', 'MATERIAL NUMBER', 'PRICE_EUR', 'MINIMUM ORDER QTY'],
    code: 'CATALOG NUMBER', moq: 'MINIMUM ORDER QTY' }],
  ['wolf', { headers: ['CODE', 'DESCRIPTION', 'VISCOSITY', 'SPECS API/ACEA', 'SPECS OEM', 'CONTENT', 'UNIT', 'MOQ', 'PRICE_EUR'], moq: 'MOQ' }],
]);

export const romanyFolderSharedProfiles = new Map([
  ['ngk-ntk', { headers: ['BRAND SPLIT', 'PRODUCT', 'STOCK', 'NET PRICE', 'MOQ'],
    brand: 'BRAND SPLIT', code: 'STOCK', price: 'NET PRICE', moq: 'MOQ', reportMissingCode: true,
    brands: ['NGK', 'NTK'] }],
  ['federal-mogul', { headers: ['PART NUMBER', 'BRAND', 'MOQ', 'PRICE_EUR'], code: 'PART NUMBER', moq: 'MOQ',
    brands: ['AE', 'CHAMPION', 'FERODO', 'GLYCO', 'GOETZE', 'JURID', 'MONROE', 'MOOG', 'NURAL', 'PAYEN', 'WALKER'] }],
  ['osram-neolux', { headers: ['EAN', 'SHORT CODE', 'MINIMUM ORDER QUANTITY', 'BRAND', 'PRICE_EUR'],
    code: 'SHORT CODE', moq: 'MINIMUM ORDER QUANTITY', inferredBrandColumn: 3, reportMissingCode: true, brands: ['OSRAM', 'NEOLUX'] }],
  ['total-elf', { headers: ['MATERIAL CODE', 'MATERIAL DESCRIPTION', 'LITERS', 'PRICE_EUR', 'BRAND'],
    code: 'MATERIAL CODE', inferredBrandColumn: 4, brands: ['TOTAL', 'ELF'] }],
  ['spidan-lobro', { headers: ['SPIDAN', 'LOBRO', 'DESCRIPTION', 'UNIT', 'PRICE_EUR'],
    codes: { SPIDAN: 'SPIDAN', LOBRO: 'LOBRO' }, brands: ['SPIDAN', 'LOBRO'],
    alternateLayout: { headers: ['SPIDAN', 'LÖBRO', 'MOQ', 'PRICE_EUR'], moq: 2, price: 3 },
    alternateCodes: { SPIDAN: 0, LOBRO: 1 } }],
  ['snr-ntn', { headers: ['CODE', 'PRICE_EUR', 'BRAND'], brands: ['SNR', 'NTN'] }],
]);
