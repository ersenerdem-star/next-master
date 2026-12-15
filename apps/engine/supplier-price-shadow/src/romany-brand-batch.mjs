import { join } from 'node:path';
import { collectRomanySources, romanySourceConfig } from './romany-webdav.mjs';
import { romanyStagingReview } from './romany-staging-review.mjs';

import { romanyBatchSupplier as supplier, romanyBrandRecipes as recipes, romanySourceArchive } from './romany-brand-profiles.mjs';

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
  const review = romanyStagingReview(env, fetch, { reviewTargets: new Map([[slug, { name: brand, supplier, brand: stageBrand, archive: romanySourceArchive(slug, profile) }]]), verifyIdentity: true });
  await review(config.directory, signal);
}
