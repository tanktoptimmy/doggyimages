import fs from "node:fs/promises";
import path from "node:path";

const JSON_PATH = "./uk-dog-breeds-all.json";
const OUTPUT_DIR = "./reference";
const DELAY_MS = 1000; // Be polite to Wikipedia/Wikimedia APIs
const MAX_RETRIES = 5;
const HEADERS = {
    // Wikipedia asks for a descriptive User-Agent
    "User-Agent": "DogGalleryReferenceFetcher/1.0 (local reference script)",
};

// Optional: override breed names that don't match Wikipedia article titles directly
const TITLE_OVERRIDES = {
    "spaniel-clumber": "Clumber Spaniel",
    "spaniel-cocker": "English Cocker Spaniel",
    "spaniel-english-springer": "English Springer Spaniel",
    "spaniel-welsh-springer": "Welsh Springer Spaniel",
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchWithRetry(url) {
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
        const res = await fetch(url, { headers: HEADERS });
        if (res.status !== 429 && res.status !== 503) return res;
        if (attempt === MAX_RETRIES) return res;

        const retryAfter = Number(res.headers.get("retry-after"));
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
            ? retryAfter * 1000
            : 2000 * 2 ** attempt;
        console.warn(`⏳ Rate-limited (${res.status}), waiting ${Math.round(waitMs / 1000)}s...`);
        await sleep(waitMs);
    }
}

function normalizeBreedTitle(name) {
    // Convert Kennel Club "Group (Modifier)" names like "Retriever (Golden)" -> "Golden Retriever"
    const match = name.match(/^(.+?)\s*\(([^)]+)\)$/);
    return match ? `${match[2]} ${match[1]}` : name;
}

async function fetchSummaryImage(title) {
    const encoded = encodeURIComponent(title.replace(/\s+/g, "_"));
    const url = `https://en.wikipedia.org/api/rest_v1/page/summary/${encoded}`;
    const res = await fetchWithRetry(url);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching summary`);
    const data = await res.json();
    return data.thumbnail?.source || data.originalimage?.source || null;
}

async function fetchWikiImageUrl(title) {
    const direct = await fetchSummaryImage(title);
    if (direct) return direct;

    const searchUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(title + " dog")}&srlimit=1&format=json`;
    const res = await fetchWithRetry(searchUrl);
    if (!res.ok) throw new Error(`HTTP ${res.status} searching Wikipedia`);
    const data = await res.json();
    const hit = data.query?.search?.[0]?.title;
    return hit ? fetchSummaryImage(hit) : null;
}

function getExtensionFromUrl(url) {
    const cleanUrl = url.split("?")[0];
    const ext = path.extname(cleanUrl).toLowerCase();
    return [".jpg", ".jpeg", ".png", ".webp"].includes(ext) ? ext : ".jpg";
}

async function downloadImage(url, destPath) {
    const res = await fetchWithRetry(url);
    if (!res.ok) throw new Error(`HTTP ${res.status} downloading image`);
    const buffer = Buffer.from(await res.arrayBuffer());
    await fs.writeFile(destPath, buffer);
}

async function main() {
    const raw = await fs.readFile(JSON_PATH, "utf-8");
    const data = JSON.parse(raw);

    // Support top-level array (uk-dog-breeds-all.json), { groups: [...] }, or { breeds: [...] }
    const breeds = Array.isArray(data)
        ? data
        : data.groups
          ? data.groups.flatMap((g) => g.breeds ?? [])
          : data.breeds ?? [];

    await fs.mkdir(OUTPUT_DIR, { recursive: true });
    const existing = new Set(
        (await fs.readdir(OUTPUT_DIR)).map((f) => path.basename(f, path.extname(f)))
    );

    const missing = [];

    for (const breed of breeds) {
        const slug = breed.slug || breed.id;
        if (existing.has(slug)) {
            console.log(`⏭️  Skipping ${slug} (already downloaded)`);
            continue;
        }

        const searchTitle = TITLE_OVERRIDES[slug] || normalizeBreedTitle(breed.name);
        console.log(`🔍 Fetching: ${breed.name} (${searchTitle})`);

        try {
            const imageUrl = await fetchWikiImageUrl(searchTitle);
            if (!imageUrl) {
                console.warn(`⚠️  No image found for: ${breed.name}`);
                missing.push({ id: slug, name: breed.name });
                continue;
            }

            const ext = getExtensionFromUrl(imageUrl);
            const destPath = path.join(OUTPUT_DIR, `${slug}${ext}`);
            await downloadImage(imageUrl, destPath);
            existing.add(slug);
            console.log(`✅ Saved: ${destPath}`);
        } catch (err) {
            console.error(`❌ Error for ${slug}: ${err.message}`);
            missing.push({ id: slug, name: breed.name, error: err.message });
        }

        await sleep(DELAY_MS);
    }

    if (missing.length > 0) {
        await fs.writeFile(
            path.join(OUTPUT_DIR, "_missing.json"),
            JSON.stringify(missing, null, 2),
            "utf-8"
        );
        console.log(
            `\nDone. ${missing.length} breed(s) logged to ${OUTPUT_DIR}/_missing.json for manual lookup.`
        );
    } else {
        console.log("\nDone. All breed images downloaded.");
    }
}

main().catch(console.error);