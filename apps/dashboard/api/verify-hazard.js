// RoadSense AI - Team 07
// Vercel Serverless Verification Agent: Gemini 2.5 Flash Road Defect Gatekeeper
// Verifies whether a candidate camera frame is an actual outdoor road pothole/hazard
// BEFORE allowing it into Supabase & the live Admin Portal.

export default async function handler(req, res) {
  // CORS headers for Capacitor Android WebView & Web PWA
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ verified: false, error: 'Method not allowed' });
  }

  try {
    const { imageBase64, speedKmh, hazardClass, confidence } = req.body || {};

    // Gate 1: Speed / Context check (block stationary indoor frames like 0 km/h laptop shots)
    if (typeof speedKmh === 'number' && speedKmh < 5) {
      return res.status(200).json({
        verified: false,
        isRealRoadHazard: false,
        defectType: 'none',
        confidence: 0,
        reason: `Rejected by Speed Gate: vehicle stationary (${speedKmh} km/h < 5 km/h)`,
        stage: 'speed_gate',
      });
    }

    if (!imageBase64 || typeof imageBase64 !== 'string') {
      return res.status(400).json({
        verified: false,
        isRealRoadHazard: false,
        reason: 'Missing imageBase64 snapshot for visual verification',
        stage: 'input_validation',
      });
    }

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.status(200).json({
        verified: false,
        isRealRoadHazard: false,
        needsApiKey: true,
        reason: 'GEMINI_API_KEY is not configured in Vercel Environment Variables',
        stage: 'config_missing',
      });
    }

    // Strip data URI header if present
    const cleanBase64 = imageBase64.includes(',') ? imageBase64.split(',')[1] : imageBase64;
    const mimeType = imageBase64.startsWith('data:image/png') ? 'image/png' : 'image/jpeg';

    const prompt = `You are a strict municipal Road Safety Inspection AI Agent.
An edge camera flagged this frame as a candidate "${hazardClass || 'pothole'}" (edge confidence: ${confidence ?? 'unknown'}).

Inspect the image carefully and decide if it should be published to the official Municipal Admin Portal:
1. First, verify the scene is an ACTUAL OUTDOOR ROAD / STREET / ASPHALT / CONCRETE SURFACE.
2. REJECT immediately (isRealRoadHazard: false) if the image shows:
   - Laptops, keyboards, monitors, phones, desks, tables, indoor floors, tiles, walls, or furniture
   - Water bottles, bags, shoes, people, car dashboards, or random indoor objects
   - Clean undamaged road, harmless shadows, tree shadows, oil stains, or lane paint
3. ACCEPT (isRealRoadHazard: true) ONLY if you clearly see an outdoor road surface with a genuine pothole, deep road crack, waterlogged pothole, or severe road surface break.

Respond strictly in JSON matching this schema:
{
  "isRealRoadHazard": boolean,
  "defectType": "pothole" | "waterlogging" | "crack" | "speed_breaker" | "none",
  "confidence": number,
  "reason": "short 5-12 word explanation of what is actually in the image"
}`;

    const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(apiKey)}`;

    const geminiRes = await fetch(geminiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [
              { text: prompt },
              {
                inlineData: {
                  mimeType,
                  data: cleanBase64,
                },
              },
            ],
          },
        ],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: 'application/json',
        },
      }),
    });

    if (!geminiRes.ok) {
      const errText = await geminiRes.text().catch(() => '');
      return res.status(200).json({
        verified: false,
        isRealRoadHazard: false,
        reason: `Gemini API HTTP ${geminiRes.status}: ${errText.slice(0, 120)}`,
        stage: 'gemini_http_error',
      });
    }

    const geminiJson = await geminiRes.json();
    const rawText = geminiJson?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';

    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = { isRealRoadHazard: false, defectType: 'none', confidence: 0, reason: 'Unparseable agent response' };
    }

    const verified = Boolean(parsed.isRealRoadHazard) && Number(parsed.confidence ?? 0.7) >= 0.6;

    return res.status(200).json({
      verified,
      isRealRoadHazard: Boolean(parsed.isRealRoadHazard),
      defectType: parsed.defectType || 'none',
      confidence: Number(parsed.confidence || 0),
      reason: parsed.reason || (verified ? 'Verified real road hazard' : 'Rejected by AI Vision Agent'),
      stage: 'gemini_vision_agent',
    });
  } catch (err) {
    return res.status(500).json({
      verified: false,
      isRealRoadHazard: false,
      reason: err instanceof Error ? err.message : 'Verification agent internal error',
      stage: 'server_error',
    });
  }
}
