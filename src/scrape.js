'use strict';

const { chromium } = require('playwright-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const fs = require('fs');
const path = require('path');

chromium.use(StealthPlugin());

const TARGET_URL =
  'https://us-store.msi.com/Motherboards/Intel-Platform-Motherboard/INTEL-Z890/MAG-Z890-TOMAHAWK-WIFI';

function parsePrice(value) {
  if (value == null) return null;
  const num = parseFloat(String(value).replace(/[^0-9.]/g, ''));
  return isNaN(num) ? null : num;
}

function normalizeAvailability(value) {
  if (!value) return null;
  const v = String(value).toLowerCase();
  if (v.includes('instock') || v.includes('in_stock') || v.includes('in stock') || v.includes('add to cart'))
    return 'in_stock';
  if (
    v.includes('outofstock') || v.includes('out_of_stock') || v.includes('out of stock') ||
    v.includes('sold out') || v.includes('notify me')
  )
    return 'out_of_stock';
  if (v.includes('preorder') || v.includes('pre_order') || v.includes('pre-order') || v.includes('pre order'))
    return 'pre_order';
  return null;
}

async function extractJsonLdProduct(page) {
  return page.evaluate(() => {
    for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
      try {
        const data = JSON.parse(script.textContent);
        const nodes = Array.isArray(data) ? data : [data];
        const product = nodes.find((n) => n['@type'] === 'Product');
        if (product) return product;
      } catch {}
    }
    return null;
  });
}

async function extractBreadcrumbs(page) {
  return page.evaluate(() => {
    // JSON-LD BreadcrumbList
    for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
      try {
        const data = JSON.parse(script.textContent);
        const nodes = Array.isArray(data) ? data : [data];
        const bc = nodes.find((n) => n['@type'] === 'BreadcrumbList');
        if (bc?.itemListElement?.length) {
          return bc.itemListElement
            .sort((a, b) => (a.position || 0) - (b.position || 0))
            .map((item) => ({
              name: item.name || item.item?.name || '',
              url: typeof item.item === 'string' ? item.item : item.item?.['@id'] || null,
            }))
            .filter((c) => c.name);
        }
      } catch {}
    }

    // DOM fallback
    for (const sel of [
      'nav[aria-label*="read" i] a',
      '[class*="breadcrumb" i] a',
      '[class*="crumb" i] a',
    ]) {
      const els = document.querySelectorAll(sel);
      if (els.length > 0) {
        return Array.from(els)
          .map((a) => ({ name: a.textContent.trim(), url: a.href || null }))
          .filter((c) => c.name);
      }
    }
    return [];
  });
}

async function extractTitle(page) {
  return page.evaluate(() => {
    // This site uses h2 for the product title (h1s are navigation items)
    const h2Title = document.querySelector('h2.crop-text-2, h2[class*="title"]');
    if (h2Title?.textContent?.trim()) return h2Title.textContent.trim();

    for (const sel of [
      'h1.productView-title',
      '[itemprop="name"]',
      '[class*="product-title" i]',
      '[class*="product-name" i]',
      'h1',
    ]) {
      const text = document.querySelector(sel)?.textContent?.trim();
      if (text) return text;
    }
    return null;
  });
}

async function extractPrices(page) {
  return page.evaluate(() => {
    // This site uses span.prices-old (regular) and span.prices-new (sale)
    const oldPrice = document.querySelector('span.prices-old');
    const newPrice = document.querySelector('span.prices-new');
    if (oldPrice || newPrice) {
      return {
        regular: oldPrice?.textContent?.trim() || null,
        sale: newPrice?.textContent?.trim() || null,
      };
    }

    // BigCommerce Cornerstone fallback
    const bcSale = document.querySelector('.price--withoutTax.price--main .price');
    const bcOriginal = document.querySelector('.price--rrp .price, .price--non-sale .price');
    if (bcSale) {
      return { regular: bcOriginal?.textContent?.trim() || null, sale: bcSale.textContent.trim() };
    }
    const bcBase = document.querySelector('.price--withoutTax .price');
    if (bcBase) return { regular: bcBase.textContent.trim(), sale: null };

    // Generic fallbacks
    for (const { regular, sale } of [
      { regular: '[class*="regular-price" i]', sale: '[class*="sale-price" i]' },
      { regular: '[itemprop="price"]', sale: null },
      { regular: '[class*="price" i]', sale: null },
    ]) {
      const regEl = document.querySelector(regular);
      if (regEl) {
        return {
          regular: regEl.getAttribute('content') || regEl.textContent.trim(),
          sale: sale ? document.querySelector(sale)?.textContent?.trim() || null : null,
        };
      }
    }
    return { regular: null, sale: null };
  });
}

async function extractAvailability(page) {
  return page.evaluate(() => {
    // Main product add-to-cart button (not related products)
    const cartBtn = document.querySelector('#button-cart');
    if (cartBtn) {
      if (cartBtn.disabled) return 'out_of_stock';
      const text = cartBtn.textContent.trim().toLowerCase();
      if (text.includes('notify')) return 'out_of_stock';
      if (text.includes('pre')) return 'pre_order';
      if (text.includes('add') || text.includes('buy')) return 'in_stock';
    }

    const itempropEl = document.querySelector('[itemprop="availability"]');
    if (itempropEl) return itempropEl.getAttribute('content') || itempropEl.textContent.trim();

    for (const sel of ['[class*="stock-message" i]', '[class*="availability" i]']) {
      const el = document.querySelector(sel);
      if (el) return el.textContent.trim();
    }
    return null;
  });
}

async function extractImages(page) {
  return page.evaluate(() => {
    const seen = new Set();
    const imgs = Array.from(document.querySelectorAll('img'));

    const isProductImage = (src) => {
      if (!src || src.startsWith('data:')) return false;
      // On us-store.msi.com all product detail images live under /Pd_page/ in the CDN URL
      if (src.includes('/Pd_page/')) return true;
      return false;
    };

    // First pass: high-resolution product gallery images (1024x1024)
    for (const img of imgs) {
      const src = img.src || img.dataset.src || '';
      if (isProductImage(src) && src.includes('1024x1024')) seen.add(src);
    }

    // Second pass: product thumbnails (400x400) if no hi-res found
    if (seen.size === 0) {
      for (const img of imgs) {
        const src = img.src || img.dataset.src || '';
        if (isProductImage(src) && src.includes('400x400')) seen.add(src);
      }
    }

    // Last resort: any non-tiny images in the page, skipping data URIs
    if (seen.size === 0) {
      for (const img of imgs) {
        const src = img.src || img.dataset.src || '';
        if (src && !src.startsWith('data:') && !src.includes('200x200')) seen.add(src);
      }
    }

    return [...seen];
  });
}

async function extractSpecs(page) {
  return page.evaluate(() => {
    const specs = [];

    for (const table of document.querySelectorAll(
      '[class*="spec" i] table, [id*="spec" i] table, table'
    )) {
      for (const row of table.querySelectorAll('tr')) {
        const cells = row.querySelectorAll('td, th');
        if (cells.length >= 2) {
          const name = cells[0].textContent.trim();
          const value = cells[1].textContent.trim();
          if (name) specs.push({ name, value: value || null });
        }
      }
      if (specs.length > 0) return specs;
    }

    for (const dl of document.querySelectorAll('dl')) {
      const dts = dl.querySelectorAll('dt');
      const dds = dl.querySelectorAll('dd');
      if (dts.length > 0) {
        dts.forEach((dt, i) =>
          specs.push({ name: dt.textContent.trim(), value: dds[i]?.textContent?.trim() || null })
        );
        return specs;
      }
    }

    return specs;
  });
}

async function extractItemId(page, jsonLd) {
  if (jsonLd?.sku) return String(jsonLd.sku);

  return page.evaluate(() => {
    const metaId = document.querySelector(
      'meta[property="product:retailer_item_id"], meta[name="product_id"]'
    );
    if (metaId) return metaId.getAttribute('content');

    const bcId = window.BCData?.product_id || window.productAttributes?.product_id;
    if (bcId) return String(bcId);

    const shopifyId =
      window.ShopifyAnalytics?.meta?.product?.id || window.meta?.product?.id;
    if (shopifyId) return String(shopifyId);

    const hiddenInput = document.querySelector('input[name="product_id"]');
    if (hiddenInput) return hiddenInput.value;

    return document.querySelector('[data-product-id]')?.getAttribute('data-product-id') || null;
  });
}

async function extractDescription(page, jsonLd) {
  if (jsonLd?.description) return jsonLd.description;

  return page.evaluate(() => {
    // Specific description container on MSI US Store
    const resellerDesc = document.querySelector('.resellerKVContent__description');
    if (resellerDesc) {
      return resellerDesc.textContent.trim().replace(/\s{2,}/g, ' ') || null;
    }

    for (const sel of [
      '[itemprop="description"]',
      '[class*="product-description" i]',
      '[class*="productView-desc" i]',
    ]) {
      const el = document.querySelector(sel);
      const text = el?.textContent?.trim();
      if (text) return text;
    }

    // Meta description as last resort
    const metaDesc = document.querySelector('meta[name="description"]');
    return metaDesc?.getAttribute('content') || null;
  });
}

async function extractReviews(page) {
  return page.evaluate(() => {
    const ratingEl = document.querySelector(
      '[itemprop="ratingValue"], [class*="rating-value" i], [data-rating]'
    );
    const reviewEl = document.querySelector(
      '[itemprop="reviewCount"], [itemprop="ratingCount"], [class*="review-count" i]'
    );
    return {
      rating:
        ratingEl?.getAttribute('content') ||
        ratingEl?.getAttribute('data-rating') ||
        ratingEl?.textContent?.trim() ||
        null,
      count: reviewEl?.getAttribute('content') || reviewEl?.textContent?.trim() || null,
    };
  });
}

async function scrape() {
  const browser = await chromium.launch({
    headless: true,
    args: ['--disable-blink-features=AutomationControlled', '--no-sandbox'],
  });

  const context = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    viewport: { width: 1280, height: 800 },
    locale: 'en-US',
    timezoneId: 'America/New_York',
    extraHTTPHeaders: { 'Accept-Language': 'en-US,en;q=0.9' },
  });

  const page = await context.newPage();

  try {
    console.log('Navigating to:', TARGET_URL);
    await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => {});

    const pageTitle = await page.title();
    if (
      pageTitle.toLowerCase().includes('access denied') ||
      pageTitle.toLowerCase().includes('just a moment')
    ) {
      throw new Error(`Bot protection triggered. Page title: "${pageTitle}"`);
    }

    // Dismiss CookieControl (Civic) banner
    const cookieBtn = page.locator('#ccc-notify-accept').first();
    if (await cookieBtn.isVisible({ timeout: 5000 }).catch(() => false)) {
      await cookieBtn.click();
      await page.locator('#ccc-notify').waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
    }

    // Wait for the product title element to be visible
    await page.waitForSelector('h2.crop-text-2', { timeout: 15_000 }).catch(() => {});

    const finalUrl = page.url();

    const [jsonLd, breadcrumbs, title, prices, availabilityRaw, images, specs, reviews] =
      await Promise.all([
        extractJsonLdProduct(page),
        extractBreadcrumbs(page),
        extractTitle(page),
        extractPrices(page),
        extractAvailability(page),
        extractImages(page),
        extractSpecs(page),
        extractReviews(page),
      ]);

    const [itemId, description] = await Promise.all([
      extractItemId(page, jsonLd),
      extractDescription(page, jsonLd),
    ]);

    const categoryTree = breadcrumbs;
    const productCategory =
      categoryTree.length > 0 ? categoryTree.map((c) => c.name).join(' > ') : null;

    const regularPrice = jsonLd?.offers?.price != null
      ? parseFloat(jsonLd.offers.price)
      : parsePrice(prices.regular);
    let salePrice = parsePrice(prices.sale);

    if (salePrice !== null && regularPrice !== null && salePrice >= regularPrice) {
      salePrice = null;
    }

    const availability =
      normalizeAvailability(jsonLd?.offers?.availability) ||
      normalizeAvailability(availabilityRaw);

    const jsonLdImages = jsonLd?.image
      ? Array.isArray(jsonLd.image) ? jsonLd.image : [jsonLd.image]
      : [];
    const allImages = [...new Set([...jsonLdImages, ...images].filter(Boolean))];
    const [imageUrl = null, ...additionalImageUrls] = allImages;

    const starRating = reviews.rating != null ? parseFloat(reviews.rating) : null;
    const reviewCount =
      reviews.count != null
        ? parseInt(String(reviews.count).replace(/[^0-9]/g, ''), 10)
        : null;

    const mpnSpec = specs.find(
      (s) => s.name.toLowerCase().includes('manufacturer') || s.name.toLowerCase() === 'mpn'
    );

    const result = {
      url: finalUrl,
      item_id: itemId || null,
      title: title || jsonLd?.name || null,
      brand: jsonLd?.brand?.name || 'MSI',
      product_category: productCategory || null,
      category_tree: categoryTree,
      description: description || null,
      price: regularPrice,
      sale_price: salePrice,
      availability: availability || null,
      image_url: imageUrl,
      additional_image_urls: additionalImageUrls,
      specs,
      star_rating: starRating !== null && !isNaN(starRating) ? starRating : null,
      review_count: reviewCount !== null && !isNaN(reviewCount) ? reviewCount : null,
      gtin: jsonLd?.gtin13 || jsonLd?.gtin12 || jsonLd?.gtin || null,
      mpn: jsonLd?.mpn || mpnSpec?.value || null,
      scraped_at: new Date().toISOString(),
    };

    const outputDir = path.resolve(__dirname, '..', 'output');
    fs.mkdirSync(outputDir, { recursive: true });
    fs.writeFileSync(
      path.join(outputDir, 'product.json'),
      JSON.stringify(result, null, 2),
      'utf-8'
    );

    console.log('Saved → output/product.json');
  } finally {
    await browser.close();
  }
}

scrape().catch((err) => {
  console.error('Scraping failed:', err.message);
  process.exit(1);
});
