const https = require('https');

/** "KwaZulu-Natal" and "kwazulu natal" compare equal. */
function normalisePlace(value) {
  return String(value || '').toLowerCase().replace(/[^a-z]/g, '');
}

/**
 * Geocoding Service
 * Converts clinic addresses to latitude/longitude coordinates
 * Supports both manual coordinates and API-based geocoding
 */

class GeocodingService {
  /**
   * Geocode an address using Open-Meteo Geocoding API (free, no API key needed)
   * @param {string} address - Full clinic address
   * @returns {Promise<object>} { latitude, longitude, formatted_address }
   */
  static async geocodeAddress(address, { countryCode = 'ZA', province = null } = {}) {
    if (!address || typeof address !== 'string') {
      return {
        success: false,
        error: 'Invalid address provided'
      };
    }

    // Open-Meteo searches place names (towns, suburbs), not street
    // addresses. Unrestricted, "Bryanston" came back in Canada, so the search
    // stays in South Africa, and with a province the match must lie in it:
    // there is a Rosebank in Johannesburg and another in Cape Town.
    const wantedProvince = province ? normalisePlace(province) : null;

    return new Promise((resolve) => {
      let timer = null;
      const finish = (value) => {
        clearTimeout(timer);
        resolve(value);
      };
      try {
        const encodedAddress = encodeURIComponent(address);
        const country = countryCode ? `&countryCode=${encodeURIComponent(countryCode)}` : '';
        const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodedAddress}&count=10&language=en&format=json${country}`;

        https.get(url, (res) => {
          let data = '';

          res.on('data', (chunk) => {
            data += chunk;
          });

          res.on('end', () => {
            try {
              const parsed = JSON.parse(data);
              const results = (parsed.results || []).filter((r) =>
                !wantedProvince || normalisePlace(r.admin1) === wantedProvince
              );

              if (results.length > 0) {
                const result = results[0];
                finish({
                  success: true,
                  latitude: result.latitude,
                  longitude: result.longitude,
                  formatted_address: `${result.name}, ${result.admin1 || ''}, ${result.country}`.trim()
                });
              } else {
                finish({
                  success: false,
                  error: 'Address not found. Please provide more details or manual coordinates.'
                });
              }
            } catch (error) {
              console.error('Error parsing geocoding response:', error);
              finish({
                success: false,
                error: 'Failed to parse geocoding response'
              });
            }
          });
        }).on('error', (error) => {
          console.error('Geocoding API error:', error);
          finish({
            success: false,
            error: 'Geocoding service temporarily unavailable. Please provide manual coordinates.'
          });
        });

        // Timeout after 5 seconds
        timer = setTimeout(() => {
          finish({
            success: false,
            error: 'Geocoding request timed out. Please provide manual coordinates.'
          });
        }, 5000);

      } catch (error) {
        console.error('Geocoding error:', error);
        finish({
          success: false,
          error: 'Geocoding service error'
        });
      }
    });
  }

  /**
   * Reads an exact map pin from a request: the spot a doctor or pharmacy
   * dropped on a map, or their device's location. Numbers or numeric
   * strings. Both left out (or both null/empty) means no pin.
   * @returns {{ provided: false } | { provided: true, latitude, longitude } | { provided: true, error }}
   */
  static parsePin(latitude, longitude) {
    const blank = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
    if (blank(latitude) && blank(longitude)) return { provided: false };
    if (blank(latitude) || blank(longitude)) {
      return { provided: true, error: 'Send latitude and longitude together to set your exact location' };
    }
    const lat = typeof latitude === 'string' ? Number(latitude.trim()) : latitude;
    const lng = typeof longitude === 'string' ? Number(longitude.trim()) : longitude;
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return { provided: true, error: 'Latitude and longitude must be numbers' };
    }
    const check = this.validateCoordinates(lat, lng);
    if (!check.valid) return { provided: true, error: check.error };
    return { provided: true, latitude: lat, longitude: lng };
  }

  /**
   * Places an address on the map as closely as the geocoder can, which is
   * the suburb or town, never the street. Tries the address's own parts
   * after the street ("12 Ballyclare Drive, Bryanston, Johannesburg" tries
   * Bryanston, then Johannesburg), then the suburb and city fields, each
   * kept within the province. Never throws.
   * @returns {Promise<{ success: true, latitude, longitude, matched } | { success: false }>}
   */
  static async locateApproximately({ address, suburb, city, province } = {}) {
    const parts = String(address || '').split(',').map((s) => s.trim()).filter(Boolean);
    const fromAddress = parts.length > 1 ? parts.slice(1) : parts;
    const skip = new Set(['southafrica', 'za', 'rsa', normalisePlace(province)]);

    const seen = new Set();
    const candidates = [...fromAddress, suburb, city]
      .map((s) => (s == null ? '' : String(s).trim()))
      // Postcodes and street numbers are not place names.
      .filter((s) => s && !/^\d+$/.test(s) && !skip.has(normalisePlace(s)))
      .filter((s) => {
        const key = normalisePlace(s);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .slice(0, 5);

    const attempts = candidates.map((name) => ({ name, province }));
    // A province spelled differently from the geocoder's ("KZN") would rule
    // out every match, so the city is tried once more without it.
    if (province && city) attempts.push({ name: String(city).trim(), province: null });

    for (const attempt of attempts) {
      try {
        const result = await this.geocodeAddress(attempt.name, { province: attempt.province });
        if (result.success) {
          return { success: true, latitude: result.latitude, longitude: result.longitude, matched: attempt.name };
        }
      } catch (error) {
        console.error('Geocoding error:', error);
      }
    }
    return { success: false };
  }

  /**
   * Where a practice or pharmacy is on the map. An exact pin wins; without
   * one the address is placed approximately. Never fails over geocoding.
   * @param {object} input - { pin (from parsePin), address, suburb, city, province }
   * @returns {Promise<{ latitude, longitude, precision: 'exact'|'approximate'|null, matched?: string }>}
   */
  /** What to tell the doctor or pharmacy about a location, or null if exact. */
  static locationWarning(precision) {
    if (precision === 'approximate') {
      return 'Your address is saved exactly as you entered it, but the map shows only your '
        + 'suburb or town. Drop a pin on the map to place your exact location.';
    }
    if (precision === null) {
      return 'Your address is saved exactly as you entered it, but it could not be placed on '
        + 'the map, so patients searching nearby will not find you yet. Drop a pin on the map '
        + 'to set your exact location.';
    }
    return null;
  }

  /** Whether two coordinate pairs are the same spot (to ~1 cm). */
  static sameSpot(lat1, lng1, lat2, lng2) {
    if ([lat1, lng1, lat2, lng2].some((v) => v === null || v === undefined || v === '')) return false;
    return Math.abs(Number(lat1) - Number(lat2)) < 1e-7 && Math.abs(Number(lng1) - Number(lng2)) < 1e-7;
  }

  static async resolveLocation({ pin, address, suburb, city, province }) {
    if (pin && pin.provided && !pin.error) {
      return { latitude: pin.latitude, longitude: pin.longitude, precision: 'exact' };
    }
    const found = await this.locateApproximately({ address, suburb, city, province });
    if (found.success) {
      return { latitude: found.latitude, longitude: found.longitude, precision: 'approximate', matched: found.matched };
    }
    return { latitude: null, longitude: null, precision: null };
  }

  /**
   * Validate coordinates
   * @param {number} latitude 
   * @param {number} longitude 
   * @returns {object} { valid, error }
   */
  static validateCoordinates(latitude, longitude) {
    if (latitude === undefined || longitude === undefined) {
      return { 
        valid: false, 
        error: 'Latitude and longitude are required' 
      };
    }

    if (typeof latitude !== 'number' || typeof longitude !== 'number') {
      return { 
        valid: false, 
        error: 'Coordinates must be numbers' 
      };
    }

    if (latitude < -90 || latitude > 90) {
      return { 
        valid: false, 
        error: 'Latitude must be between -90 and 90' 
      };
    }

    if (longitude < -180 || longitude > 180) {
      return { 
        valid: false, 
        error: 'Longitude must be between -180 and 180' 
      };
    }

    return { valid: true };
  }

  /**
   * Process clinic location data
   * Accepts either manual coordinates OR address for geocoding
   * @param {object} locationData - { latitude, longitude, clinic_address }
   * @returns {Promise<object>} { latitude, longitude, formatted_address, method }
   */
  static async processLocation(locationData) {
    const { latitude, longitude, clinic_address } = locationData;

    // Option 1: Manual coordinates provided
    if (latitude !== undefined && longitude !== undefined) {
      const validation = this.validateCoordinates(latitude, longitude);
      if (!validation.valid) {
        return { 
          success: false, 
          error: validation.error 
        };
      }

      return {
        success: true,
        latitude,
        longitude,
        formatted_address: clinic_address || 'Manual coordinates',
        method: 'manual'
      };
    }

    // Option 2: Address provided, geocode it
    if (clinic_address) {
      const geocoded = await this.geocodeAddress(clinic_address);
      if (geocoded.success) {
        return {
          success: true,
          latitude: geocoded.latitude,
          longitude: geocoded.longitude,
          formatted_address: geocoded.formatted_address,
          method: 'geocoded'
        };
      } else {
        return {
          success: false,
          error: geocoded.error
        };
      }
    }

    return {
      success: false,
      error: 'Either provide coordinates (latitude, longitude) or clinic_address for geocoding'
    };
  }
}

module.exports = GeocodingService;
