function parseSafeJSON(str) {
  let cleaned = str.trim();
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```(?:json)?\n?/i, '').replace(/\n?```$/, '');
  }
  cleaned = cleaned.trim();
  cleaned = cleaned.replace(/,\s*([\]}])/g, '$1');
  return JSON.parse(cleaned);
}

export default async function handler(req, res) {
  // CORS Headers
  res.setHeader('Access-Control-Allow-Credentials', true);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS,PATCH,DELETE,POST,PUT');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version, X-Gemini-API-Key'
  );

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const apiKey = req.headers['x-gemini-api-key'] || process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(400).json({ error: 'API-Key fehlt. Bitte trage deinen Gemini API-Key in der App ein.' });
  }

  const { lengthMin, lengthMax, timeMin, timeMax, effort, startLocation, startLat, startLon, profile, freeText, poiCandidates } = req.body;
  const sLat = parseFloat(startLat) || 51.1657;
  const sLon = parseFloat(startLon) || 10.4515;
  const city = (startLocation || 'Startort').split(',')[0].trim();
  const brouterProf = profile === 'hiking' ? 'hiking' : (profile === 'cycling-road' ? 'cycling-road' : 'trekking');

  function generateHeuristicCircuit() {
    const waypoints = [
      { name: startLocation || 'Startpunkt', lat: sLat, lon: sLon, description: 'Startpunkt' }
    ];

    if (Array.isArray(poiCandidates) && poiCandidates.length >= 2) {
      const sortedPois = [...poiCandidates].map(poi => {
        const dLat = poi.lat - sLat;
        const dLon = poi.lon - sLon;
        const angle = Math.atan2(dLat, dLon);
        return { ...poi, angle };
      }).sort((a, b) => a.angle - b.angle);

      const numPick = Math.min(3, sortedPois.length);
      const step = Math.floor(sortedPois.length / numPick);
      for (let i = 0; i < numPick; i++) {
        const p = sortedPois[i * step];
        waypoints.push({
          name: p.name || `Highlight ${i + 1}`,
          lat: p.lat,
          lon: p.lon,
          description: p.description || 'Schöner Zwischenstopp auf der Route'
        });
      }
    } else {
      const targetKm = Math.min(30, Math.max(4, (parseFloat(lengthMax) || 15) * 0.75));
      const radiusKm = targetKm / (2 * Math.PI);
      const latDeg = radiusKm / 111.0;
      const lonDeg = radiusKm / (111.0 * Math.cos(sLat * Math.PI / 180));

      const angles = [Math.PI / 4, 3 * Math.PI / 4, 5 * Math.PI / 4];
      const names = ['Aussichtspunkt & Naturpfad', 'Rastplatz am Waldrand', 'Rückweg-Panoramastrecke'];
      angles.forEach((ang, idx) => {
        waypoints.push({
          name: `${names[idx]}, ${city}`,
          lat: +(sLat + Math.sin(ang) * latDeg).toFixed(6),
          lon: +(sLon + Math.cos(ang) * lonDeg).toFixed(6),
          description: `Empfohlene Station für eine abwechslungsreiche ${effort || 'schöne'} Runde`
        });
      });
    }

    waypoints.push({
      name: startLocation || 'Zielpunkt',
      lat: sLat,
      lon: sLon,
      description: 'Zielpunkt (Rundtour)'
    });

    return {
      chat_reply: `Hier ist deine optimierte ${effort || 'ausgewogene'} Rundtour rund um ${city} (${Math.round(lengthMin || 5)}–${Math.round(lengthMax || 20)} km). Die Strecke führt über ruhige Wege und umfasst schöne Stationen in der Natur.`,
      brouter_profile: brouterProf,
      semantic_waypoints: waypoints
    };
  }

  if (!apiKey || apiKey === 'mock-key') {
    return res.status(200).json(generateHeuristicCircuit());
  }

  const systemPrompt = `
Du bist das Routing-Gehirn einer Navigations-App. Der Nutzer möchte eine Route planen.

Eingestellte Parameter des Nutzers:
- Gewünschte Länge: ${lengthMin || 5} bis ${lengthMax || 25} km
- Gewünschte Dauer/Zeit: ${timeMin || 60} bis ${timeMax || 240} Minuten (Bereich: 30 Min bis 10 Std)
- Gewünschte Anstrengung: ${effort || 'Mittel'} (Leicht / Mittel / Schwer)
- Aktueller Startpunkt: "${startLocation || 'Unbekannter Startort'}" (${sLat}, ${sLon})
- Aktuelles Profil: "${profile || 'Gravel'}"

Zusätzlicher Freitext-Wunsch des Nutzers:
"${freeText || ''}"

Kandidaten-Liste realer POIs in der Nähe des Startorts:
${JSON.stringify(poiCandidates || [])}

Deine Aufgabe:
1. Analysiere den Freitext und die Parameter. Bringe die gewünschte Länge (km) und die gewünschte Zeit in ein realistisches Verhältnis zur gewählten Aktivität.
2. Wähle aus den bereitgestellten realen POIs (Kandidaten-Liste) die passendsten 2 bis 5 POIs aus, die am besten zu dem Wunsch des Nutzers passen.
3. Sortiere sie in eine logische Reihenfolge für eine Rundtour, die am Startort beginnt und endet.
4. Verwende für die Wegpunkte EXAKT die Namen und Koordinaten aus der bereitgestellten POI-Kandidaten-Liste oder dem Startort.
5. Wähle das passende BRouter-Profil (z.B. "hiking" für schwere Wanderungen, "trekking" für leichte, "bicycle" für Radtouren).

Antworte AUSSCHLIESSLICH im folgenden JSON-Format:
{
  "chat_reply": "Eine kurze Erklärung auf Deutsch, warum du diese Route passend zu den Filtern und dem Wunsch gewählt hast.",
  "brouter_profile": "hiking | bicycle | trekking",
  "semantic_waypoints": [
    { "name": "${startLocation}", "lat": ${sLat}, "lon": ${sLon}, "description": "Startpunkt" },
    { "name": "Name des gewählten POIs 1", "lat": 51.1850, "lon": 10.4620, "description": "Erklärung..." },
    { "name": "Name des gewählten POIs 2", "lat": 51.1920, "lon": 10.4710, "description": "Erklärung..." },
    { "name": "${startLocation}", "lat": ${sLat}, "lon": ${sLon}, "description": "Zielpunkt" }
  ]
}
`;

  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${apiKey}`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: systemPrompt }] }],
        generationConfig: {
          responseMimeType: "application/json"
        }
      })
    });

    if (!response.ok) {
      console.warn(`Gemini API returned ${response.status}, using smart fallback circuit`);
      return res.status(200).json(generateHeuristicCircuit());
    }

    const data = await response.json();
    const resultText = data.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!resultText) {
      return res.status(200).json(generateHeuristicCircuit());
    }

    const routeData = parseSafeJSON(resultText);
    return res.status(200).json(routeData);
  } catch (error) {
    console.warn('Error with Gemini API, returning fallback circuit:', error);
    return res.status(200).json(generateHeuristicCircuit());
  }
}
