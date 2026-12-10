/**
 * What a patient sees of a pharmacy wherever one appears: who it is, where
 * it is and its logo. One shape for every patient-facing endpoint, so the
 * app can show the same card for a prescription, an order or a search hit.
 *
 * Takes a pharmacies row (or the same columns built with json_build_object).
 * Returns null when there is no pharmacy.
 */
function toNumberOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function pharmacyCard(p) {
  if (!p || p.id === null || p.id === undefined) return null;
  return {
    id: Number(p.id),
    name: p.pharmacy_name,
    address: p.address || null,
    city: p.city || null,
    province: p.province || null,
    phone: p.phone || null,
    logoUrl: p.profile_image || null,
    latitude: toNumberOrNull(p.latitude),
    longitude: toNumberOrNull(p.longitude)
  };
}

// The columns pharmacyCard reads, for SQL that builds the card in a query.
const PHARMACY_CARD_JSON = (alias) => `CASE WHEN ${alias}.id IS NULL THEN NULL ELSE json_build_object(
  'id', ${alias}.id, 'pharmacy_name', ${alias}.pharmacy_name, 'address', ${alias}.address,
  'city', ${alias}.city, 'province', ${alias}.province, 'phone', ${alias}.phone,
  'profile_image', ${alias}.profile_image,
  'latitude', ${alias}.latitude, 'longitude', ${alias}.longitude) END`;

module.exports = { pharmacyCard, PHARMACY_CARD_JSON };
