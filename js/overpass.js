/**
 * Overpass API Client Module for Vialo
 * Performs bounding box search for OSM hiking & cycling relations
 * and parses way geometries for direct Leaflet rendering.
 * Features automatic server failover for high reliability.
 */

const OVERPASS_SERVERS = [
  'https://overpass-api.de/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter',
  'https://z.overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter'
];

/**
 * Robust fetch helper that automatically tries fallback servers in sequence on timeout or error
 */
export async function fetchFromOverpass(query) {
  let lastError = null;
  for (const server of OVERPASS_SERVERS) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 12000); // 12 seconds client timeout
      
      const url = `${server}?data=${encodeURIComponent(query)}`;
      const response = await fetch(url, { signal: controller.signal });
      clearTimeout(timeoutId);
      
      if (response.ok) {
        return await response.json();
      }
      console.warn(`Overpass server ${server} returned status ${response.status}`);
      lastError = new Error(`Overpass API responded with HTTP status ${response.status}`);
    } catch (e) {
      console.warn(`Failed to fetch from Overpass server ${server}:`, e);
      lastError = e;
    }
  }
  throw lastError || new Error('Alle verfügbaren Overpass-Server sind derzeit überlastet.');
}

export function assembleRelationWays(ways) {
  if (!ways || ways.length === 0) return [];
  if (ways.length === 1) return ways;

  const remaining = ways.map(w => [...w]);
  const orderedChains = [];

  while (remaining.length > 0) {
    let currentChain = remaining.shift();
    let extended = true;

    while (extended && remaining.length > 0) {
      extended = false;
      const head = currentChain[0];
      const tail = currentChain[currentChain.length - 1];

      let bestIdx = -1;
      let bestMode = '';
      let minDistance = Infinity;

      for (let i = 0; i < remaining.length; i++) {
        const candidate = remaining[i];
        const cHead = candidate[0];
        const cTail = candidate[candidate.length - 1];

        // 1. Tail of current to Head of candidate
        const d1 = Math.hypot(tail[0] - cHead[0], tail[1] - cHead[1]);
        if (d1 < minDistance) {
          minDistance = d1;
          bestIdx = i;
          bestMode = 'tail-to-head';
        }

        // 2. Tail of current to Tail of candidate (reverse candidate)
        const d2 = Math.hypot(tail[0] - cTail[0], tail[1] - cTail[1]);
        if (d2 < minDistance) {
          minDistance = d2;
          bestIdx = i;
          bestMode = 'tail-to-tail';
        }

        // 3. Head of candidate to Head of current (prepend reversed)
        const d3 = Math.hypot(head[0] - cTail[0], head[1] - cTail[1]);
        if (d3 < minDistance) {
          minDistance = d3;
          bestIdx = i;
          bestMode = 'head-to-tail';
        }

        // 4. Tail of candidate to Head of current (prepend)
        const d4 = Math.hypot(head[0] - cHead[0], head[1] - cHead[1]);
        if (d4 < minDistance) {
          minDistance = d4;
          bestIdx = i;
          bestMode = 'head-to-head';
        }
      }

      // If connection point is close (< ~150 meters)
      if (bestIdx !== -1 && minDistance < 0.002) {
        const candidate = remaining.splice(bestIdx, 1)[0];
        if (bestMode === 'tail-to-head') {
          currentChain.push(...candidate);
        } else if (bestMode === 'tail-to-tail') {
          currentChain.push(...candidate.reverse());
        } else if (bestMode === 'head-to-tail') {
          currentChain.unshift(...candidate);
        } else if (bestMode === 'head-to-head') {
          currentChain.unshift(...candidate.reverse());
        }
        extended = true;
      }
    }

    orderedChains.push(currentChain);
  }

  return orderedChains;
}

export const Overpass = {
  assembleRelationWays,

  /**
   * Search for hiking and cycling routes in a given Leaflet LatLngBounds.
   * @param {L.LatLngBounds} bounds 
   * @returns {Promise<Array<Object>>} List of routes with details and geometry
   */
  async searchRoutes(bounds) {
    const south = bounds.getSouth();
    const west = bounds.getWest();
    const north = bounds.getNorth();
    const east = bounds.getEast();
    
    const bbox = `${south},${west},${north},${east}`;
    
    const query = `[out:json][timeout:90];
relation["route"~"hiking|bicycle"](${bbox});
out geom;`;

    try {
      const data = await fetchFromOverpass(query);
      if (!data || !data.elements) return [];

      const routes = [];
      data.elements.forEach(el => {
        if (el.type === 'relation') {
          const tags = el.tags || {};
          const name = tags.name || tags.ref || `Unbenannte Route (ID: ${el.id})`;
          const routeType = tags.route === 'bicycle' ? 'Fahrrad' : 'Wandern';
          
          // Compile geometry ways
          const linePaths = [];
          if (el.members) {
            el.members.forEach(member => {
              if (member.type === 'way' && member.geometry) {
                const points = member.geometry.map(pt => [pt.lat, pt.lon]);
                if (points.length > 0) {
                  linePaths.push(points);
                }
              }
            });
          }
          
          if (linePaths.length > 0) {
            const assembledChains = assembleRelationWays(linePaths);
            routes.push({
              id: el.id,
              name: name,
              type: routeType,
              tags: tags,
              geometry: assembledChains // Ordered & connected MultiLineString chains
            });
          }
        }
      });

      return routes;
    } catch (e) {
      console.error('Overpass searchRoutes error:', e);
      throw e;
    }
  },

  /**
   * Search for POIs around a coordinate within a given radius based on free-text keywords.
   * @param {number} lat 
   * @param {number} lon 
   * @param {number} radius Radius in meters
   * @param {string} freeText Free-text to analyze for keywords
   * @returns {Promise<Array<Object>>} List of POIs { name, lat, lon }
   */
  async getPOIsAround(lat, lon, radius, freeText) {
    const keywordMap = {
      'biergarten': 'node["amenity"="biergarten"]',
      'biergärten': 'node["amenity"="biergarten"]',
      'spielplatz': 'node["leisure"="playground"]',
      'spielplätze': 'node["leisure"="playground"]',
      'see': 'node["natural"="water"]',
      'seen': 'node["natural"="water"]',
      'wasser': 'node["natural"="water"]',
      'cafe': 'node["amenity"="cafe"]',
      'café': 'node["amenity"="cafe"]',
      'cafes': 'node["amenity"="cafe"]',
      'schutzhütte': 'node["tourism"="alpine_hut"];node["amenity"="shelter"]',
      'hütte': 'node["tourism"="alpine_hut"];node["tourism"="wilderness_hut"]',
      'unterstand': 'node["amenity"="shelter"]',
      'attraktion': 'node["tourism"="attraction"]',
      'sehenswürdigkeit': 'node["tourism"="attraction"]',
      'schloss': 'node["historic"="castle"]',
      'burg': 'node["historic"="castle"]',
      'eis': 'node["amenity"="ice_cream"]',
      'eisdiele': 'node["amenity"="ice_cream"]',
      'restaurant': 'node["amenity"="restaurant"]',
      'wirtshaus': 'node["amenity"="restaurant"]',
      'gasthof': 'node["amenity"="restaurant"]'
    };

    const textLower = (freeText || '').toLowerCase();
    const subQueries = [];
    
    Object.keys(keywordMap).forEach(kw => {
      if (textLower.includes(kw)) {
        subQueries.push(keywordMap[kw]);
      }
    });

    // Default mix if no keywords match
    if (subQueries.length === 0) {
      subQueries.push('node["amenity"="cafe"]');
      subQueries.push('node["tourism"="attraction"]');
      subQueries.push('node["tourism"="viewpoint"]');
      subQueries.push('node["amenity"="restaurant"]');
    }

    // Build unique union of nodes query
    const query = `[out:json][timeout:30];
(
  ${subQueries.map(q => `${q}(around:${radius},${lat},${lon});`).join('\n  ')}
);
out 30;`;

    try {
      const data = await fetchFromOverpass(query);
      if (!data || !data.elements) return [];

      const pois = [];
      const seenNames = new Set();
      
      data.elements.forEach(el => {
        const name = el.tags?.name || el.tags?.ref || el.tags?.operator;
        if (name && !seenNames.has(name.toLowerCase())) {
          seenNames.add(name.toLowerCase());
          pois.push({
            name: name,
            lat: el.lat,
            lon: el.lon
          });
        }
      });
      
      return pois;
    } catch (e) {
      console.warn('Overpass POI query failed, returning empty list:', e);
      return [];
    }
  }
};
