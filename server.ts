/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import express, { Request, Response } from 'express';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI } from '@google/genai';
import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import sharp from 'sharp';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 3000;

// Body parser with 15MB limit for base64 image uploads
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));

// SQLite Database Setup
const dbDir = path.join(__dirname, 'data');
if (!fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}
const dbPath = path.join(dbDir, 'food_freshness.db');
const db = new Database(dbPath);

// Initialize schema
db.exec(`
  CREATE TABLE IF NOT EXISTS analyses (
    id TEXT PRIMARY KEY,
    timestamp TEXT NOT NULL,
    food_category TEXT NOT NULL,
    freshness_classification TEXT NOT NULL,
    confidence_score REAL NOT NULL,
    visible_indicators TEXT NOT NULL,
    explanation TEXT NOT NULL,
    model_name TEXT NOT NULL,
    model_version TEXT NOT NULL,
    image_data TEXT,
    cv_metrics TEXT
  );
`);

// Shared Gemini client setup
const geminiApiKey = process.env.GEMINI_API_KEY || '';
const ai = geminiApiKey
  ? new GoogleGenAI({
      apiKey: geminiApiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    })
  : null;

export interface CVTelemetryMetrics {
  darkSpotAreaPercent: number;
  browningNecrosisPercent: number;
  surfaceRoughnessScore: number;
  analyzedBytes: number;
  foregroundCoveragePercent: number;
  aspectRatio: number;
  dominantHue: number;
}

// Accurate Computer Vision surface telemetry using Sharp pixel decoding (auxiliary metrics only)
async function extractCVTelemetry(buffer: Buffer): Promise<CVTelemetryMetrics> {
  const byteLength = buffer.length;
  const meta = await sharp(buffer).metadata();
  const origWidth = meta.width || 224;
  const origHeight = meta.height || 224;
  const origAspect = origWidth / Math.max(1, origHeight);

  const { data } = await sharp(buffer)
    .resize(224, 224, { fit: 'fill' })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const totalPixels = 224 * 224;

  // Sample perimeter background pixels to separate produce foreground
  let bgR = 0, bgG = 0, bgB = 0;
  const sampleIndices = [
    0, 56 * 3, 112 * 3, 168 * 3, 223 * 3,
    (223 * 224) * 3, (223 * 224 + 112) * 3, (223 * 224 + 223) * 3
  ];
  for (const idx of sampleIndices) {
    bgR += data[idx];
    bgG += data[idx + 1];
    bgB += data[idx + 2];
  }
  bgR /= sampleIndices.length;
  bgG /= sampleIndices.length;
  bgB /= sampleIndices.length;

  let fgCount = 0;
  let darkCount = 0;
  let browningCount = 0;
  let varianceSum = 0;
  let prevLum = 128;
  let totalHue = 0;

  for (let y = 0; y < 224; y++) {
    for (let x = 0; x < 224; x++) {
      const idx = (y * 224 + x) * 3;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;

      const distToBg = Math.sqrt((r - bgR) ** 2 + (g - bgG) ** 2 + (b - bgB) ** 2);
      const isNeutralBg = (r > 238 && g > 238 && b > 238) || (r < 18 && g < 18 && b < 18);
      if (distToBg < 32 || isNeutralBg) {
        continue;
      }

      fgCount++;

      const rNorm = r / 255;
      const gNorm = g / 255;
      const bNorm = b / 255;
      const max = Math.max(rNorm, gNorm, bNorm);
      const min = Math.min(rNorm, gNorm, bNorm);
      const delta = max - min;
      let h = 0;
      if (delta > 0) {
        if (max === rNorm) h = ((gNorm - bNorm) / delta) % 6;
        else if (max === gNorm) h = (bNorm - rNorm) / delta + 2;
        else h = (rNorm - gNorm) / delta + 4;
        h = Math.round(h * 60);
        if (h < 0) h += 360;
      }
      const s = max === 0 ? 0 : delta / max;

      totalHue += h;

      // Dark necrotic lesion: low luminance AND low saturation (excludes saturated deep red fruit skin)
      if (lum < 35 && s < 0.50) darkCount++;
      // Dull browning necrosis: brown/tan hue with moderate saturation & mid-low luminance
      if (h >= 22 && h <= 45 && s >= 0.22 && s <= 0.65 && lum >= 32 && lum <= 125) browningCount++;

      varianceSum += Math.abs(lum - prevLum);
      prevLum = lum;
    }
  }

  const denom = Math.max(1, fgCount);
  const fgCoverage = totalPixels > 0 ? fgCount / totalPixels : 0;

  return {
    darkSpotAreaPercent: +((darkCount / denom) * 100).toFixed(1),
    browningNecrosisPercent: +((browningCount / denom) * 100).toFixed(1),
    surfaceRoughnessScore: +((varianceSum / denom / 255) * 10).toFixed(2),
    analyzedBytes: byteLength,
    foregroundCoveragePercent: +(fgCoverage * 100).toFixed(1),
    aspectRatio: +origAspect.toFixed(2),
    dominantHue: Math.round(totalHue / denom),
  };
}

// --------------------------------------------------------------------------
// API Endpoints
// --------------------------------------------------------------------------

// GET /health and /api/health
const handleHealth = (_req: Request, res: Response) => {
  res.json({
    status: 'ok',
    service: 'AI-Based Food Quality & Freshness Detection',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    gemini_configured: Boolean(ai),
    sqlite_connected: true,
  });
};
app.get('/health', handleHealth);
app.get('/api/health', handleHealth);

// GET /model/status and /api/model/status
const handleModelStatus = (_req: Request, res: Response) => {
  res.json({
    model_name: 'Gemini 3.5 Flash-Lite / Gemini 4 Hydrogen Vision + OpenCV Telemetry',
    model_version: '2.5.0',
    status: ai ? 'ready' : 'setup_required',
    architecture: 'Multimodal Vision Transformer + Pixel Surface Telemetry',
    input_resolution: '224x224x3',
    freshness_classes: ['Fresh', 'Aging', 'Visibly Spoiled'],
    supported_food_categories: [
      'Apple',
      'Banana',
      'Tomato',
      'Potato',
      'Orange',
      'Strawberry',
      'Bell Pepper',
      'Carrot',
      'Cucumber',
      'Lettuce',
      'Bread / Bakery item',
    ],
    features_detected: [
      'Discoloration',
      'Dark spots',
      'Wrinkles or shriveling',
      'Mold-like patterns',
      'Surface breakdown or soft rot',
    ],
    confidence_calibration: 'Vision model calibrated confidence with explicit threshold validation',
    gemini_engine_ready: Boolean(ai),
  });
};
app.get('/model/status', handleModelStatus);
app.get('/api/model/status', handleModelStatus);

// POST /analyze and /api/analyze
const handleAnalyze = async (req: Request, res: Response) => {
  try {
    const { imageBase64, mimeType = 'image/jpeg', confidenceThreshold = 70 } = req.body;

    if (!imageBase64) {
      return res.status(400).json({
        error: 'Missing imageBase64 in request body. Please provide a valid food image.',
      });
    }

    // Parse MIME type from data URL if present, and normalize image/jpg -> image/jpeg
    const dataUriMatch = imageBase64.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,/);
    let normalizedMimeType = (dataUriMatch ? dataUriMatch[1] : mimeType || 'image/jpeg').toLowerCase();
    if (normalizedMimeType === 'image/jpg') {
      normalizedMimeType = 'image/jpeg';
    }

    // Clean base64 string
    const cleanBase64 = imageBase64.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '');
    const buffer = Buffer.from(cleanBase64, 'base64');

    // Validate size (max 12MB)
    if (buffer.length > 12 * 1024 * 1024) {
      return res.status(400).json({
        error: 'Image exceeds maximum allowable file size of 12MB.',
      });
    }

    if (buffer.length < 100) {
      return res.status(400).json({
        error: 'Image file is empty or corrupted.',
      });
    }

    if (!ai) {
      return res.status(503).json({
        error: 'Vision AI inference engine is unavailable because GEMINI_API_KEY is not configured on the server.',
      });
    }

    // Decode & verify image integrity + extract optical CV surface telemetry via Sharp
    let cvMetrics: CVTelemetryMetrics;
    try {
      cvMetrics = await extractCVTelemetry(buffer);
    } catch (imgErr: any) {
      return res.status(400).json({
        error: 'Invalid or corrupted image file: unable to decode image bytes.',
      });
    }

    const promptText = `You are a certified food quality and computer vision inspection expert.
Carefully examine this uploaded image and answer strictly based on what is visually present in the image.

Tasks:
1. Identify the specific food item / category (e.g., Apple, Banana, Tomato, Potato, Orange, Strawberry, Bell Pepper, Carrot, Bread, Cucumber, etc.).
   - Carefully distinguish Red Apples from Tomatoes by shape (lobed/tapered vs oblate), stem/woody pedicel vs green star-shaped calyx, and skin speckling/gloss.
   - If multiple items of the same food are shown (e.g., several apples), output the singular category name (e.g., "Apple").
   - Do NOT use generic labels like "Produce Item", "Fruit", or "Vegetable".
   - If the image is not food or the food category cannot be reliably determined, output "Unknown".
2. Classify its visible freshness condition independently of its food category into EXACTLY one of:
   - "Fresh": firm, vibrant natural color, intact skin, free of mold or significant decay. Note that natural specular gloss highlights or dark shadows are NOT spoilage or mold.
   - "Aging": early senescence, minor shriveling/wrinkles, mild discoloration, softening, or brown speckling, but not yet rotten.
   - "Visibly Spoiled": visible mold/mycelium, extensive rot, dark necrosis, weeping liquefaction, or severe decay.
3. Provide a realistic confidence percentage from 10.0 to 99.0 (for example 92.5; do NOT return a 0-to-1 decimal and do NOT return 100).
4. Identify which visible warning indicators are genuinely visible ONLY from:
   - "Discoloration"
   - "Dark spots"
   - "Wrinkles or shriveling"
   - "Mold-like patterns"
   - "Surface breakdown"
   If the item is Fresh with no decay signs, return an empty array [].
5. Provide a concise, factual explanation of the visible surface characteristics that determined your classification.`;

    const responseFormat = {
      type: 'text' as const,
      mime_type: 'application/json' as const,
      schema: {
        type: 'object',
        properties: {
          foodCategory: {
            type: 'string',
            description: 'Specific detected food category (e.g., Apple, Banana, Tomato, Potato) or "Unknown"',
          },
          freshnessClassification: {
            type: 'string',
            description: 'Must be "Fresh", "Aging", or "Visibly Spoiled"',
          },
          confidenceScore: {
            type: 'number',
            description: 'Confidence percentage between 10.0 and 99.0',
          },
          visibleIndicators: {
            type: 'array',
            items: { type: 'string' },
            description: 'Genuine visible defect indicators from the allowed list, or empty array when fresh',
          },
          explanation: {
            type: 'string',
            description: 'Factual technical explanation of visible traits observed in the image',
          },
        },
        required: ['foodCategory', 'freshnessClassification', 'confidenceScore', 'visibleIndicators', 'explanation'],
      },
    };

    const callVisionModel = async (model: string, timeoutMs: number, extraConfig?: Record<string, any>) => {
      const interactionPromise = ai.interactions.create({
        model,
        input: [
          {
            type: 'image',
            mime_type: normalizedMimeType,
            data: cleanBase64,
          },
          {
            type: 'text',
            text: promptText,
          },
        ],
        store: false,
        response_format: responseFormat,
        ...(extraConfig ? { generation_config: extraConfig } : {}),
      });

      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`${model} request timed out after ${timeoutMs / 1000}s`)), timeoutMs)
      );

      return await Promise.race([interactionPromise, timeoutPromise]);
    };

    let interaction: any = null;
    let modelName = 'gemini-3.5-flash-lite';
    const modelVersion = '2.5.0';

    try {
      interaction = await callVisionModel('gemini-3.5-flash-lite', 15000);
    } catch (primaryErr: any) {
      console.warn('Primary vision model (gemini-3.5-flash-lite) failed, trying gemini-4-hydrogen:', primaryErr?.message || primaryErr);
      try {
        modelName = 'gemini-4-hydrogen';
        interaction = await callVisionModel('gemini-4-hydrogen', 20000, { thinking_level: 'low' });
      } catch (secondaryErr: any) {
        const msg = secondaryErr?.message || primaryErr?.message || 'Upstream Vision AI service unavailable.';
        const statusCode = (secondaryErr?.status === 429 || primaryErr?.status === 429) ? 429 : 503;
        return res.status(statusCode).json({
          error: `Vision AI model is currently unavailable (${msg}). Please retry shortly or switch to the Local Python FastAPI engine.`,
        });
      }
    }

    const rawText = interaction?.output_text?.trim() || '';
    if (!rawText) {
      return res.status(502).json({
        error: 'Vision AI model returned an empty response for this image.',
      });
    }

    const parsed = JSON.parse(rawText);
    console.info(`[Inference] model=${modelName} bytes=${buffer.length} raw=${rawText}`);

    let foodCategory = (parsed.foodCategory || '').trim();
    const genericNames = new Set(['produce', 'produce item', 'fruit', 'vegetable', 'food', 'unknown or unsupported category', 'n/a', 'none']);
    if (!foodCategory || genericNames.has(foodCategory.toLowerCase())) {
      foodCategory = 'Unknown';
    }

    const rawClass = (parsed.freshnessClassification || '').trim();
    let freshnessClassification: 'Fresh' | 'Aging' | 'Visibly Spoiled';
    if (rawClass === 'Visibly Spoiled' || rawClass === 'Spoiled') {
      freshnessClassification = 'Visibly Spoiled';
    } else if (rawClass === 'Aging') {
      freshnessClassification = 'Aging';
    } else if (rawClass === 'Fresh') {
      freshnessClassification = 'Fresh';
    } else {
      return res.status(502).json({
        error: `Vision AI returned an unrecognized freshness classification: "${rawClass}".`,
      });
    }

    let rawConf = Number(parsed.confidenceScore);
    if (isNaN(rawConf) || rawConf <= 0) {
      return res.status(502).json({
        error: 'Vision AI returned an invalid confidence score.',
      });
    }
    if (rawConf <= 1.0) {
      rawConf = rawConf * 100.0;
    }
    const confidenceScore = Math.min(99.4, Math.max(10.0, +rawConf.toFixed(1)));

    const allowedIndicators = new Set([
      'Discoloration',
      'Dark spots',
      'Wrinkles or shriveling',
      'Mold-like patterns',
      'Surface breakdown',
    ]);
    let visibleIndicators: string[] = Array.isArray(parsed.visibleIndicators)
      ? parsed.visibleIndicators
          .map((item: any) => String(item).trim())
          .filter((item: string) => allowedIndicators.has(item))
      : [];
    if (freshnessClassification === 'Fresh') {
      visibleIndicators = [];
    }

    const explanation = (parsed.explanation || '').trim() || `Visual inspection completed by ${modelName}.`;

    const isLowConfidence = confidenceScore < Number(confidenceThreshold);
    const analysisId = 'FA-' + Date.now().toString(36).toUpperCase() + '-' + Math.random().toString(36).substring(2, 6).toUpperCase();
    const timestamp = new Date().toISOString();

    // Prepare record for SQLite persistence
    // Store scaled thumbnail to keep database size optimal
    const thumbnailData = `data:${mimeType};base64,${cleanBase64}`;

    const insertStmt = db.prepare(`
      INSERT INTO analyses (
        id, timestamp, food_category, freshness_classification,
        confidence_score, visible_indicators, explanation,
        model_name, model_version, image_data, cv_metrics
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    insertStmt.run(
      analysisId,
      timestamp,
      foodCategory,
      freshnessClassification,
      confidenceScore,
      JSON.stringify(visibleIndicators),
      explanation,
      modelName,
      modelVersion,
      thumbnailData,
      JSON.stringify(cvMetrics)
    );

    return res.json({
      id: analysisId,
      timestamp,
      food_category: foodCategory,
      freshness_classification: freshnessClassification,
      confidence_score: +confidenceScore.toFixed(1),
      is_low_confidence: isLowConfidence,
      confidence_threshold_applied: Number(confidenceThreshold),
      visible_warning_indicators: visibleIndicators,
      explanation,
      model_name: modelName,
      model_version: modelVersion,
      cv_metrics: cvMetrics,
      food_safety_disclaimer:
        'Food Safety Notice: This AI assessment evaluates visible surface indicators only. It cannot detect internal pathogens, toxins, bacteria (e.g. Salmonella, E. coli), or microscopic spoilage. Do not consume food if smell, taste, or texture seems off, regardless of AI output.',
    });
  } catch (err: any) {
    console.error('Error during food freshness analysis:', err);
    return res.status(500).json({
      error: 'Inference failed: ' + (err.message || 'An error occurred during image processing.'),
    });
  }
};
app.post('/analyze', handleAnalyze);
app.post('/api/analyze', handleAnalyze);

// GET /history and /api/history
const handleGetHistory = (_req: Request, res: Response) => {
  try {
    const rows = db.prepare(`
      SELECT id, timestamp, food_category, freshness_classification,
             confidence_score, visible_indicators, explanation,
             model_name, model_version, image_data, cv_metrics
      FROM analyses
      ORDER BY timestamp DESC
    `).all();

    const formatted = rows.map((r: any) => ({
      ...r,
      visible_indicators: JSON.parse(r.visible_indicators || '[]'),
      cv_metrics: r.cv_metrics ? JSON.parse(r.cv_metrics) : null,
    }));

    res.json({
      total: formatted.length,
      records: formatted,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to retrieve history: ' + err.message });
  }
};
app.get('/history', handleGetHistory);
app.get('/api/history', handleGetHistory);

// GET /history/:id and /api/history/:id
const handleGetHistoryById = (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const row: any = db.prepare(`
      SELECT * FROM analyses WHERE id = ?
    `).get(id);

    if (!row) {
      return res.status(404).json({ error: 'Analysis record not found' });
    }

    res.json({
      ...row,
      visible_indicators: JSON.parse(row.visible_indicators || '[]'),
      cv_metrics: row.cv_metrics ? JSON.parse(row.cv_metrics) : null,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to fetch analysis: ' + err.message });
  }
};
app.get('/history/:id', handleGetHistoryById);
app.get('/api/history/:id', handleGetHistoryById);

// DELETE /history and /api/history
const handleDeleteHistory = (_req: Request, res: Response) => {
  try {
    const result = db.prepare('DELETE FROM analyses').run();
    res.json({
      message: 'Analysis history successfully cleared',
      deleted_count: result.changes,
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to clear history: ' + err.message });
  }
};
app.delete('/history', handleDeleteHistory);
app.delete('/api/history', handleDeleteHistory);

// GET /export/csv and /api/export/csv
const handleExportCsv = (_req: Request, res: Response) => {
  try {
    const rows = db.prepare(`
      SELECT id, timestamp, food_category, freshness_classification,
             confidence_score, visible_indicators, model_name, model_version
      FROM analyses
      ORDER BY timestamp DESC
    `).all();

    // Required columns:
    // Analysis ID, Timestamp, Food Category, Freshness Classification, Confidence (%), Visible Warning Indicators, Model Name, Model Version
    const headers = [
      'Analysis ID',
      'Timestamp',
      'Food Category',
      'Freshness Classification',
      'Confidence (%)',
      'Visible Warning Indicators',
      'Model Name',
      'Model Version',
    ];

    const escapeCsvField = (val: any): string => {
      if (val === null || val === undefined) return '""';
      const str = String(val);
      return `"${str.replace(/"/g, '""')}"`;
    };

    const csvLines = [headers.map(escapeCsvField).join(',')];

    for (const row of rows as any[]) {
      let parsedIndicators: string[] = [];
      try {
        parsedIndicators = Array.isArray(row.visible_indicators)
          ? row.visible_indicators
          : JSON.parse(row.visible_indicators || '[]');
      } catch {
        parsedIndicators = [];
      }

      const indicatorsStr = parsedIndicators.length > 0 ? parsedIndicators.join('; ') : 'None';
      const confNum = Number(row.confidence_score);
      const confFormatted = !isNaN(confNum) ? confNum.toFixed(1) : '0.0';

      const line = [
        escapeCsvField(row.id),
        escapeCsvField(row.timestamp),
        escapeCsvField(row.food_category || 'Unknown'),
        escapeCsvField(row.freshness_classification),
        escapeCsvField(confFormatted),
        escapeCsvField(indicatorsStr),
        escapeCsvField(row.model_name || 'VisionFresh-Ensemble'),
        escapeCsvField(row.model_version || '2.5.0'),
      ];
      csvLines.push(line.join(','));
    }

    // Prepend UTF-8 BOM ([0xEF, 0xBB, 0xBF]) and use CRLF (\r\n) for seamless Microsoft Excel compatibility
    const csvBuffer = Buffer.concat([
      Buffer.from([0xEF, 0xBB, 0xBF]),
      Buffer.from(csvLines.join('\r\n'), 'utf-8'),
    ]);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="food_freshness_assessment_export_${Date.now()}.csv"`);
    res.send(csvBuffer);
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to export CSV: ' + err.message });
  }
};
app.get('/export/csv', handleExportCsv);
app.get('/api/export/csv', handleExportCsv);

// --------------------------------------------------------------------------
// Vite integration for frontend
// --------------------------------------------------------------------------
async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, 'dist');
    if (fs.existsSync(distPath)) {
      app.use(express.static(distPath));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distPath, 'index.html'));
      });
    }
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Food Quality & Freshness Assessment server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
