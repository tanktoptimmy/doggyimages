import fs from 'node:fs/promises';
import path from 'node:path';

const API_KEY = process.env.GEMINI_API_KEY;
if (!API_KEY) {
  console.error('Missing GEMINI_API_KEY environment variable.');
  process.exit(1);
}

const MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${API_KEY}`;
const BREEDS_PATH = './uk-dog-breeds-all.json';
const REF_DIR = './reference';
const REGEN_FULL_DIR = './regenerated/full';
const SCORES_PATH = './scores.json';
const BASE_URL = 'https://spoggy.praxis-build.com/full';
const FORCE = process.env.FORCE === '1';
const CONCURRENCY = 4;

const MIME_TYPES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function readJsonOr(filePath, fallback) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch (err) {
    if (err && err.code === 'ENOENT') return fallback;
    throw err;
  }
}

async function loadRefMap() {
  const map = new Map();
  try {
    for (const file of await fs.readdir(REF_DIR)) {
      const ext = path.extname(file).toLowerCase();
      if (MIME_TYPES[ext]) {
        map.set(path.basename(file, ext), { filePath: path.join(REF_DIR, file), mime: MIME_TYPES[ext] });
      }
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  return map;
}

async function fetchImageInline(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  const mime = res.headers.get('content-type')?.split(';')[0] || 'image/jpeg';
  const data = Buffer.from(await res.arrayBuffer()).toString('base64');
  return { inlineData: { mimeType: mime, data } };
}

async function loadRegenSet() {
  try {
    const files = await fs.readdir(REGEN_FULL_DIR);
    return new Set(files.filter((f) => f.endsWith('.jpg')).map((f) => path.basename(f, '.jpg')));
  } catch (err) {
    if (err && err.code === 'ENOENT') return new Set();
    throw err;
  }
}

async function scoreBreed(breed, refInfo, isRegen) {
  const slug = breed.slug || breed.id;
  const aiPart = isRegen
    ? {
        inlineData: {
          mimeType: 'image/jpeg',
          data: (await fs.readFile(path.join(REGEN_FULL_DIR, `${slug}.jpg`))).toString('base64'),
        },
      }
    : await fetchImageInline(`${BASE_URL}/${encodeURIComponent(slug)}.jpg`);

  const parts = [
    {
      text: [
        `Evaluate how accurately the AI-generated image (Image 1) depicts the dog breed "${breed.name}".`,
        breed.spotTip ? `Key traits: ${breed.spotTip}` : '',
        breed.traits ? `Expected traits: ${JSON.stringify(breed.traits)}` : '',
        refInfo ? 'Image 2 is a reference photo of this breed.' : 'No reference photo is available.',
        'Score 0-100 (100 = spot-on breed depiction; <60 = wrong breed, coat, ears, colour, or obvious AI distortion).',
        'Give a concise 1-sentence reason noting any mismatch or confirming accuracy.',
      ].filter(Boolean).join('\n'),
    },
    aiPart,
  ];

  if (refInfo) {
    const refData = (await fs.readFile(refInfo.filePath)).toString('base64');
    parts.push({ inlineData: { mimeType: refInfo.mime, data: refData } });
  }

  const payload = {
    contents: [{ parts }],
    generationConfig: {
      temperature: 0.1,
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          score: { type: 'NUMBER' },
          reason: { type: 'STRING' },
        },
        required: ['score', 'reason'],
      },
    },
  };

  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (res.status === 429 || res.status === 503) {
      const waitMs = 2000 * 2 ** attempt;
      await sleep(waitMs);
      continue;
    }
    if (!res.ok) throw new Error(`Gemini HTTP ${res.status}: ${await res.text()}`);
    const json = await res.json();
    const text = json.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) throw new Error('Empty Gemini response');
    const parsed = JSON.parse(text);
    return {
      score: Math.max(0, Math.min(100, Math.round(Number(parsed.score) * 10) / 10)),
      reason: String(parsed.reason || '').trim(),
      ...(isRegen ? { scoredRegen: true } : {}),
    };
  }
  throw new Error('Gemini rate-limit retries exhausted');
}

async function main() {
  const breeds = await readJsonOr(BREEDS_PATH, []);
  const scores = await readJsonOr(SCORES_PATH, {});
  const refs = await loadRefMap();
  const regenSet = await loadRegenSet();

  const queue = breeds.filter((b) => {
    const slug = b.slug || b.id;
    if (FORCE) return true;
    if (regenSet.has(slug) && !scores[slug]?.scoredRegen) return true;
    return !scores[slug] || scores[slug].error;
  });

  console.log(`Scoring ${queue.length}/${breeds.length} breeds with ${MODEL}...`);
  let done = 0;

  async function worker() {
    while (queue.length) {
      const breed = queue.shift();
      const slug = breed.slug || breed.id;
      try {
        scores[slug] = await scoreBreed(breed, refs.get(slug), regenSet.has(slug));
        console.log(`[${++done}] ${slug}: ${scores[slug].score} — ${scores[slug].reason}`);
      } catch (err) {
        console.error(`[${++done}] ${slug}: ERROR ${err.message}`);
        scores[slug] = { score: 0, reason: `Error: ${err.message}`, error: err.message };
      }
      if (done % 10 === 0) {
        await fs.writeFile(SCORES_PATH, JSON.stringify(scores, null, 2) + '\n');
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  await fs.writeFile(SCORES_PATH, JSON.stringify(scores, null, 2) + '\n');
  console.log(`Saved ${Object.keys(scores).length} scores to ${SCORES_PATH}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
