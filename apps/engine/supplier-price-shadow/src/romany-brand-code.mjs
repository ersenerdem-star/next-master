export function normalizeRomanyCode(code, brand) {
  const uppercase = code.toUpperCase();
  return ['ate', 'dayco', 'sachs'].includes(brand.toLowerCase()) ? uppercase.replace(/[^A-Z0-9]/g, '') : uppercase.replace(/\s+/g, '');
}
