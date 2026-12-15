export function normalizeRomanyCode(code, brand) {
  const uppercase = code.toUpperCase();
  const brandKey = brand.toLowerCase();
  if (brandKey === 'sachs') return uppercase.replace(/[^A-Z0-9:]/g, '');
  return ['ate', 'dayco'].includes(brandKey) ? uppercase.replace(/[^A-Z0-9]/g, '') : uppercase.replace(/\s+/g, '');
}
