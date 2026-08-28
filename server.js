const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = 51779; // Match exact port used by the system dev server!

// Load local .env files if they exist
const envPaths = ['.env', '.env.local', '.env.development.local'];
for (const envPath of envPaths) {
  const fullPath = path.join(__dirname, envPath);
  if (fs.existsSync(fullPath)) {
    try {
      const content = fs.readFileSync(fullPath, 'utf8');
      content.split('\n').forEach(line => {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith('#')) {
          const parts = trimmed.split('=');
          const key = parts[0].trim();
          const value = parts.slice(1).join('=').trim().replace(/^['"]|['"]$/g, '');
          if (key) {
            process.env[key] = value;
          }
        }
      });
      console.log(`Loaded environment variables from ${envPath}`);
    } catch (e) {
      console.warn(`Failed to read env file ${envPath}:`, e);
    }
  }
}

function parseSafeJSON(str) {
  let cleaned = str.trim();
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```(?:json)?\n?/i, '').replace(/\n?```$/, '');
  }
  cleaned = cleaned.trim();
  cleaned = cleaned.replace(/,\s*([\]}])/g, '$1');
  return JSON.parse(cleaned);
}

const MIME_TYPES = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2'
};

const server = http.createServer((req, res) => {
  // Handle CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Gemini-API-Key');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = parsedUrl.pathname;

  // Route: /api/generate-route
  if (pathname === '/api/generate-route' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body);
        const apiKey = req.headers['x-gemini-api-key'] || process.env.GEMINI_API_KEY;
        const { lengthMin, lengthMax, timeMin, timeMax, effort, startLocation, startLat, startLon, profile, freeText, poiCandidates } = payload;
        const sLat = parseFloat(startLat) || 51.1657;
        const sLon = parseFloat(startLon) || 10.4515;
        const city = (startLocation || 'Startort').split(',')[0].trim();
        const brouterProf = profile === 'hiking' ? 'hiking' : (profile === 'cycling-road' ? 'cycling-road' : 'trekking');

        // Helper: create high-quality heuristic circuit from candidate POIs or circular bearings
        function generateHeuristicCircuit() {
          const waypoints = [
            { name: startLocation || 'Startpunkt', lat: sLat, lon: sLon, description: 'Startpunkt' }
          ];

          if (Array.isArray(poiCandidates) && poiCandidates.length >= 2) {
            // Sort POIs roughly by angle around start location for a smooth circuit
            const sortedPois = [...poiCandidates].map(poi => {
              const dLat = poi.lat - sLat;
              const dLon = poi.lon - sLon;
              const angle = Math.atan2(dLat, dLon);
              return { ...poi, angle };
            }).sort((a, b) => a.angle - b.angle);

            // Pick 2-4 distinct waypoints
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
            // Generate realistic circular waypoints based on requested target distance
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
          const circuit = generateHeuristicCircuit();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(circuit));
          return;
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
          const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${apiKey}`;
          const response = await fetch(geminiUrl, {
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
            console.warn(`Gemini API returned status ${response.status}. Using smart heuristic generator.`);
            const fallbackCircuit = generateHeuristicCircuit();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(fallbackCircuit));
            return;
          }

          const geminiData = await response.json();
          const resultText = geminiData.candidates?.[0]?.content?.parts?.[0]?.text;
          if (!resultText) {
            const fallbackCircuit = generateHeuristicCircuit();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(fallbackCircuit));
            return;
          }

          const routeData = parseSafeJSON(resultText);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(routeData));
        } catch (apiErr) {
          console.warn('Gemini API call failed, using fallback circuit:', apiErr);
          const fallbackCircuit = generateHeuristicCircuit();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(fallbackCircuit));
        }
      } catch (err) {
        console.error('Error in /api/generate-route:', err);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // Serve static files
  let filePath = path.join(__dirname, pathname === '/' ? 'index.html' : pathname);
  
  // Safe path check to prevent directory traversal
  if (!filePath.startsWith(__dirname)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    res.writeHead(200, { 'Content-Type': contentType });
    const stream = fs.createReadStream(filePath);
    stream.pipe(res);
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Vialo Server running at http://127.0.0.1:${PORT}`);
});
