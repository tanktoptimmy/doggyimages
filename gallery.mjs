import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4173);
const CHECKS_FILE = path.join(__dirname, 'checked-breeds.json');
const SCORES_FILE = path.join(__dirname, 'scores.json');
const REF_DIR = path.join(__dirname, 'reference');
const REGEN_DIR = path.join(__dirname, 'regenerated');
const VALID_STATUSES = new Set(['checked', 'flagged', 'unchecked']);
const MIME_TYPES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
};

async function readRefs() {
  try {
    const files = await fs.readdir(REF_DIR);
    const refs = {};
    for (const file of files) {
      const ext = path.extname(file).toLowerCase();
      if (!MIME_TYPES[ext]) continue;
      refs[path.basename(file, ext)] = `/reference/${encodeURIComponent(file)}`;
    }
    return refs;
  } catch (err) {
    if (err && err.code === 'ENOENT') return {};
    throw err;
  }
}

async function readChecks() {
  try {
    const raw = await fs.readFile(CHECKS_FILE, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err && err.code === 'ENOENT') return {};
    throw err;
  }
}

async function writeChecks(checks) {
  await fs.writeFile(CHECKS_FILE, JSON.stringify(checks, null, 2) + '\n');
}

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  try {
    if (req.method === 'GET' && urlPath === '/') {
      const html = await fs.readFile(path.join(__dirname, 'gallery.html'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && urlPath === '/uk-dog-breeds-all.json') {
      const json = await fs.readFile(path.join(__dirname, 'uk-dog-breeds-all.json'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(json);
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/checks') {
      sendJson(res, 200, await readChecks());
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/scores') {
      try {
        const raw = await fs.readFile(SCORES_FILE, 'utf8');
        sendJson(res, 200, JSON.parse(raw));
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          sendJson(res, 200, {});
          return;
        }
        throw err;
      }
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/regen') {
      try {
        const files = await fs.readdir(path.join(REGEN_DIR, 'full'));
        const slugs = {};
        for (const f of files) {
          if (f.endsWith('.jpg')) slugs[path.basename(f, '.jpg')] = true;
        }
        sendJson(res, 200, slugs);
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          sendJson(res, 200, {});
          return;
        }
        throw err;
      }
      return;
    }

    if (req.method === 'GET' && urlPath.startsWith('/regenerated/')) {
      const [, , kind, rawName] = urlPath.split('/');
      const fileName = path.basename(decodeURIComponent(rawName || ''));
      if ((kind !== 'full' && kind !== 'thumbnail') || !fileName.endsWith('.jpg')) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      try {
        const buf = await fs.readFile(path.join(REGEN_DIR, kind, fileName));
        res.writeHead(200, { 'Content-Type': 'image/jpeg' });
        res.end(buf);
      } catch (err) {
        res.writeHead(err && err.code === 'ENOENT' ? 404 : 500);
        res.end('Not found');
      }
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/refs') {
      sendJson(res, 200, await readRefs());
      return;
    }

    if (req.method === 'GET' && urlPath.startsWith('/reference/')) {
      const fileName = path.basename(decodeURIComponent(urlPath.slice('/reference/'.length)));
      const ext = path.extname(fileName).toLowerCase();
      const mime = MIME_TYPES[ext];
      if (!mime) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      try {
        const buf = await fs.readFile(path.join(REF_DIR, fileName));
        res.writeHead(200, { 'Content-Type': mime });
        res.end(buf);
      } catch (err) {
        res.writeHead(err && err.code === 'ENOENT' ? 404 : 500);
        res.end('Not found');
      }
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/checks') {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 10_000) {
          sendJson(res, 413, { error: 'Payload too large' });
          return;
        }
      }

      const { slug, status } = JSON.parse(body || '{}');
      if (typeof slug !== 'string' || !slug || !VALID_STATUSES.has(status)) {
        sendJson(res, 400, { error: 'Expected { slug, status: checked|flagged|unchecked }' });
        return;
      }

      const checks = await readChecks();
      if (status === 'unchecked') {
        delete checks[slug];
      } else {
        checks[slug] = { status, updatedAt: new Date().toISOString() };
      }
      await writeChecks(checks);
      sendJson(res, 200, checks);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : 'Internal error' });
  }
});

server.listen(PORT, () => {
  console.log(`Breed gallery running at http://localhost:${PORT}`);
});
