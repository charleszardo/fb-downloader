import { chromium } from 'playwright';
import fs from 'fs';
import path from 'path';
import https from 'https';
import http from 'http';
import { URL } from 'url';

const args = process.argv.slice(2);
const getArg = (flag) => {
  const i = args.indexOf(flag);
  return i !== -1 ? args[i + 1] : null;
};

const FB_USER = getArg('--user') || 'me';
const OUT_DIR = getArg('--out')?.replace(/^~/, process.env.HOME) ?? path.join(process.env.HOME, 'Downloads', 'facebook');
const DELAY_MS = parseInt(getArg('--delay') ?? '600', 10);

const downloaded = new Set();
const failed = [];
let totalQueued = 0;
let totalDone = 0;

function log(msg) {
  process.stdout.write(`[fb-dl] ${msg}\n`);
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function sanitizeFilename(name) {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 200);
}

function parseDateFromUrl(urlStr) {
  const m = urlStr.match(/\/(\d{4})\/(\d{2})\//);
  if (m) return { year: m[1], month: m[2] };
  return null;
}

function getExtension(urlStr, contentType) {
  const u = new URL(urlStr);
  const ext = path.extname(u.pathname.split('?')[0]);
  if (ext) return ext;
  if (contentType?.includes('jpeg') || contentType?.includes('jpg')) return '.jpg';
  if (contentType?.includes('png')) return '.png';
  if (contentType?.includes('mp4')) return '.mp4';
  if (contentType?.includes('webm')) return '.webm';
  return '.bin';
}

function downloadFile(urlStr, destPath) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const client = u.protocol === 'https:' ? https : http;
    const req = client.get(urlStr, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
      if (res.statusCode === 301 || res.statusCode === 302) {
        return downloadFile(res.headers.location, destPath).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const ext = getExtension(urlStr, res.headers['content-type']);
      const finalPath = destPath.endsWith(ext) ? destPath : destPath + ext;
      fs.mkdirSync(path.dirname(finalPath), { recursive: true });
      const out = fs.createWriteStream(finalPath);
      res.pipe(out);
      out.on('finish', () => resolve(finalPath));
      out.on('error', reject);
    });
    req.on('error', reject);
  });
}

async function scrollToBottom(page) {
  let lastHeight = 0;
  let attempts = 0;
  while (attempts < 5) {
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await sleep(1500);
    const newHeight = await page.evaluate(() => document.body.scrollHeight);
    if (newHeight === lastHeight) {
      attempts++;
    } else {
      attempts = 0;
      lastHeight = newHeight;
    }
  }
}

async function collectPhotoLinks(page, url) {
  log(`Navigating to ${url}`);
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await sleep(2000);
  await scrollToBottom(page);

  const links = await page.evaluate(() => {
    const anchors = Array.from(document.querySelectorAll('a[href]'));
    return anchors
      .map(a => a.href)
      .filter(href => href.includes('/photo/') || href.includes('fbid=') || href.includes('photo_id='));
  });

  const unique = [...new Set(links)];
  log(`Found ${unique.length} photo links on ${url}`);
  return unique;
}

async function collectVideoLinks(page, url) {
  log(`Navigating to ${url}`);
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await sleep(2000);
  await scrollToBottom(page);

  const links = await page.evaluate(() => {
    const anchors = Array.from(document.querySelectorAll('a[href]'));
    return anchors
      .map(a => a.href)
      .filter(href => href.includes('/videos/') || href.includes('/video/') || href.includes('v='));
  });

  const unique = [...new Set(links)];
  log(`Found ${unique.length} video links on ${url}`);
  return unique;
}

async function extractPhotoUrl(page) {
  return page.evaluate(() => {
    const og = document.querySelector('meta[property="og:image"]');
    if (og) return og.content;

    const imgs = Array.from(document.querySelectorAll('img[src*="fbcdn.net"]'));
    const biggest = imgs.reduce((best, img) => {
      const area = img.naturalWidth * img.naturalHeight;
      return area > (best?.area ?? 0) ? { src: img.src, area } : best;
    }, null);
    return biggest?.src ?? null;
  });
}

async function downloadPhotoPage(page, photoUrl, videoUrlCollector) {
  if (downloaded.has(photoUrl)) return;
  downloaded.add(photoUrl);

  const capturedVideoUrls = [];
  const responseHandler = (response) => {
    const u = response.url();
    const ct = response.headers()['content-type'] ?? '';
    if ((u.includes('fbcdn.net') || u.includes('video')) && (ct.includes('mp4') || ct.includes('video') || u.includes('.mp4'))) {
      capturedVideoUrls.push(u);
    }
  };
  page.on('response', responseHandler);

  try {
    await page.goto(photoUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep(1500);

    const ogType = await page.evaluate(() => {
      const el = document.querySelector('meta[property="og:type"]');
      return el?.content ?? '';
    });

    const ogUpdated = await page.evaluate(() => {
      const el = document.querySelector('meta[property="og:updated_time"]') ||
                 document.querySelector('meta[property="article:modified_time"]') ||
                 document.querySelector('meta[property="og:published_time"]');
      return el?.content ?? null;
    });

    let year, month, day, timestamp;
    if (ogUpdated) {
      const d = new Date(parseInt(ogUpdated, 10) * 1000 || ogUpdated);
      if (!isNaN(d)) {
        year = String(d.getFullYear());
        month = String(d.getMonth() + 1).padStart(2, '0');
        day = String(d.getDate()).padStart(2, '0');
        timestamp = `${year}-${month}-${day}_${String(d.getHours()).padStart(2,'0')}-${String(d.getMinutes()).padStart(2,'0')}`;
      }
    }

    if (!year) {
      const parsed = parseDateFromUrl(photoUrl);
      if (parsed) { year = parsed.year; month = parsed.month; day = '01'; timestamp = `${year}-${month}-01`; }
      else { const now = new Date(); year = String(now.getFullYear()); month = String(now.getMonth()+1).padStart(2,'0'); day = String(now.getDate()).padStart(2,'0'); timestamp = `${year}-${month}-${day}`; }
    }

    const destDir = path.join(OUT_DIR, year, month);

    if (capturedVideoUrls.length > 0) {
      for (const vUrl of capturedVideoUrls) {
        const fname = sanitizeFilename(path.basename(new URL(vUrl).pathname).split('?')[0] || timestamp);
        const destBase = path.join(destDir, fname);
        if (!fs.existsSync(destBase) && !fs.existsSync(destBase + '.mp4')) {
          log(`  Downloading video: ${fname}`);
          try {
            await downloadFile(vUrl, destBase);
            totalDone++;
          } catch (e) {
            failed.push({ url: vUrl, error: e.message });
          }
        }
      }
      return;
    }

    const imgUrl = await extractPhotoUrl(page);
    if (!imgUrl) {
      log(`  No image found at ${photoUrl}`);
      failed.push({ url: photoUrl, error: 'no image found' });
      return;
    }

    const rawName = path.basename(new URL(imgUrl).pathname).split('?')[0] || timestamp;
    const fname = sanitizeFilename(rawName);
    const destBase = path.join(destDir, fname);

    const existingExts = ['.jpg', '.jpeg', '.png', '.webp', ''];
    const alreadyExists = existingExts.some(e => fs.existsSync(destBase + e) || (e === '' && fs.existsSync(destBase)));
    if (alreadyExists) {
      log(`  Skip (exists): ${fname}`);
      totalDone++;
      return;
    }

    log(`  Downloading photo: ${fname}`);
    try {
      await downloadFile(imgUrl, destBase);
      totalDone++;
    } catch (e) {
      failed.push({ url: imgUrl, error: e.message });
    }
  } finally {
    page.off('response', responseHandler);
  }
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  log(`Output directory: ${OUT_DIR}`);

  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();

  log('Navigating to Facebook — please log in manually...');
  await page.goto('https://www.facebook.com', { waitUntil: 'domcontentloaded' });

  await page.waitForFunction(
    () => !window.location.href.includes('/login') && document.querySelector('[aria-label="Facebook"]') !== null,
    { timeout: 300000, polling: 2000 }
  );
  log('Login detected, proceeding...');
  await sleep(2000);

  const photoSections = [
    `https://www.facebook.com/${FB_USER}/photos_by`,
    `https://www.facebook.com/${FB_USER}/photos_of`,
  ];
  const videoSections = [
    `https://www.facebook.com/${FB_USER}/videos`,
  ];

  const allPhotoLinks = [];
  for (const url of photoSections) {
    const links = await collectPhotoLinks(page, url);
    allPhotoLinks.push(...links);
    await sleep(DELAY_MS);
  }

  const allVideoLinks = [];
  for (const url of videoSections) {
    const links = await collectVideoLinks(page, url);
    allVideoLinks.push(...links);
    await sleep(DELAY_MS);
  }

  const allLinks = [...new Set([...allPhotoLinks, ...allVideoLinks])];
  totalQueued = allLinks.length;
  log(`Total items to process: ${totalQueued}`);

  for (const link of allLinks) {
    log(`[${totalDone}/${totalQueued}] ${link}`);
    try {
      await downloadPhotoPage(page, link, null);
    } catch (e) {
      log(`  Error: ${e.message}`);
      failed.push({ url: link, error: e.message });
    }
    await sleep(DELAY_MS);
  }

  log(`\nDone. Downloaded: ${totalDone}, Failed: ${failed.length}`);
  if (failed.length > 0) {
    const failLog = path.join(OUT_DIR, 'failed.json');
    fs.writeFileSync(failLog, JSON.stringify(failed, null, 2));
    log(`Failed items logged to ${failLog}`);
  }

  await browser.close();
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
