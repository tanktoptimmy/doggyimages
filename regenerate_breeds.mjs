import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';

const API_KEY = process.env.GEMINI_API_KEY;
if (!API_KEY) {
  console.error('Missing GEMINI_API_KEY environment variable.');
  process.exit(1);
}

const MODEL = process.env.GEMINI_IMAGE_MODEL || 'gemini-3.1-flash-image';
const ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;
const MAX_SCORE = Number(process.env.MAX_SCORE ?? 90);
const OVERWRITE = process.env.OVERWRITE === '1';
const STYLE_REF_SLUG = process.env.STYLE_REF_SLUG || 'bracco-italiano';
const CONCURRENCY = 2;

const BREEDS_PATH = './uk-dog-breeds-all.json';
const SCORES_PATH = './scores.json';
const REF_DIR = './reference';
const OUT_FULL_DIR = './regenerated/full';
const OUT_THUMB_DIR = './regenerated/thumbnail';
const BASE_URL = 'https://spoggy.praxis-build.com/full';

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

const SETTINGS = [
  'a sunlit grassy park with soft trees in the background',
  'a quiet countryside lane beside a stone wall',
  'a woodland trail with dappled afternoon sunlight',
  'a sandy coastal beach with gentle waves behind',
  'a cosy living room rug near a bright window',
  'a garden patio with potted plants and soft shade',
  'a heather moorland under a clear morning sky',
  'a riverside meadow with wildflowers',
  'a quiet village street with warm brick walls',
  'an open playing field in golden-hour light',
];

const POSES = [
  'sitting attentively, looking slightly toward the camera',
  'standing alert in a three-quarter profile',
  'trotting happily on grass, head up',
  'lying relaxed with paws forward, ears perked',
  'standing squarely on a path, looking curiously ahead',
];

async function generateBreedImage(breed, stylePart, refInfo, idx, prevReason) {
  const setting = SETTINGS[idx % SETTINGS.length];
  const pose = POSES[idx % POSES.length];
  const parts = [
    {
      text: [
        `Create a single clean portrait of a ${breed.name} dog ${pose}, set in ${setting}.`,
        'Match only the overall visual realism, colour grading, and quality of Image 1 (do NOT copy Image 1\'s background, location, or pose).',
        refInfo
          ? `Use Image 2 as the strict anatomical reference for the ${breed.name}'s exact ear shape, head/muzzle proportions, coat texture, and markings.`
          : '',
        breed.traits
          ? `Strictly enforce: ears=${breed.traits.ears}, coat=${breed.traits.coat}, body=${breed.traits.body}, colors=${breed.traits.colors?.join('/')}.`
          : '',
        breed.spotTip ? `Key breed traits: ${breed.spotTip}` : '',
        prevReason ? `Fix this specific issue from the previous attempt: ${prevReason}` : '',
        'Only one dog, well-framed, natural fur with no collars, flags, clothes, overlays, text, labels, or watermarks.',
      ].filter(Boolean).join('\n'),
    },
    stylePart,
  ];

  if (refInfo) {
    const refData = (await fs.readFile(refInfo.filePath)).toString('base64');
    parts.push({ inlineData: { mimeType: refInfo.mime, data: refData } });
  }

  const payload = {
    contents: [{ parts }],
    generationConfig: {
      responseModalities: ['IMAGE'],
      imageConfig: { aspectRatio: '4:3' },
    },
  };

  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': API_KEY,
      },
      body: JSON.stringify(payload),
    });

    if (res.status === 429 || res.status === 503) {
      await sleep(2000 * 2 ** attempt);
      continue;
    }
    if (!res.ok) throw new Error(`Gemini HTTP ${res.status}: ${await res.text()}`);

    const json = await res.json();
    const imgPart = json.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
    if (!imgPart) throw new Error('No image returned by Gemini');
    return Buffer.from(imgPart.inlineData.data, 'base64');
  }
  throw new Error('Gemini rate-limit retries exhausted');
}

async function saveResized(slug, rawBuf) {
  await sharp(rawBuf)
    .resize(960, 720, { fit: 'cover', position: sharp.strategy.attention })
    .jpeg({ quality: 90 })
    .toFile(path.join(OUT_FULL_DIR, `${slug}.jpg`));

  await sharp(rawBuf)
    .resize(300, 300, { fit: 'cover', position: sharp.strategy.attention })
    .jpeg({ quality: 88 })
    .toFile(path.join(OUT_THUMB_DIR, `${slug}.jpg`));
}

async function main() {
  const breeds = await readJsonOr(BREEDS_PATH, []);
  const scores = await readJsonOr(SCORES_PATH, {});
  const refs = await loadRefMap();

  await fs.mkdir(OUT_FULL_DIR, { recursive: true });
  await fs.mkdir(OUT_THUMB_DIR, { recursive: true });
  const existing = new Set((await fs.readdir(OUT_FULL_DIR)).map((f) => path.basename(f, '.jpg')));

  const targets = breeds.filter((b) => {
    const slug = b.slug || b.id;
    const score = scores[slug]?.score;
    return typeof score === 'number' && score <= MAX_SCORE && (OVERWRITE || !existing.has(slug));
  });

  if (targets.length === 0) {
    console.log(`No breeds with score <= ${MAX_SCORE} left to regenerate.`);
    return;
  }

  console.log(`Loading style reference (${STYLE_REF_SLUG})...`);
  const stylePart = await fetchImageInline(`${BASE_URL}/${encodeURIComponent(STYLE_REF_SLUG)}.jpg`);
  console.log(`Regenerating ${targets.length} breeds (score <= ${MAX_SCORE}) using ${MODEL}...`);

  let done = 0;
  let nextIdx = 0;
  async function worker() {
    while (targets.length) {
      const breed = targets.shift();
      const idx = nextIdx++;
      const slug = breed.slug || breed.id;
      try {
        const rawBuf = await generateBreedImage(breed, stylePart, refs.get(slug), idx, scores[slug]?.reason);
        await saveResized(slug, rawBuf);
        if (scores[slug]) delete scores[slug].scoredRegen;
        console.log(`[${++done}] ✅ ${slug} (was ${scores[slug].score})`);
      } catch (err) {
        console.error(`[${++done}] ❌ ${slug}: ${err.message}`);
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  await fs.writeFile(SCORES_PATH, JSON.stringify(scores, null, 2) + '\n');
  console.log(`Done. Check ${OUT_FULL_DIR} and ${OUT_THUMB_DIR}.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
