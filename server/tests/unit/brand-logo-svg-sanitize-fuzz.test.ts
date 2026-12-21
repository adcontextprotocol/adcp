import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import fc from 'fast-check';
import sharp from 'sharp';
import { afterAll, describe, expect, it } from 'vitest';
import { sanitizeSvg } from '../../src/services/brand-logo-service.js';
import { renderLogoPng } from '../../src/services/logo-rendition.js';

/**
 * Follow-up 8 of #8919: fuzz the SVG sanitiser beyond CSS. The vectors here are
 * the ones the adversarial review of #8916 did not test: namespaced `href`
 * variants (a custom prefix bound to the xlink namespace), `xml:base`,
 * `<?xml-stylesheet?>`, and DOCTYPE/entity differentials between DOMPurify's
 * HTML parse and librsvg's XML parse.
 *
 * Two properties:
 *
 * 1. Structural (always runs). Whatever goes in, the sanitised bytes carry no
 *    construct that can name a resource: no href in any namespace, no
 *    `xml:base`, no processing instruction, no DOCTYPE, no URL other than a
 *    same-document fragment. Output that is not well-formed XML is also fine,
 *    provided the renderer then refuses it instead of drawing it.
 * 2. Render canary (runs where the renderer can load a nested image). A
 *    solid-red image is referenced every way the vectors can; after
 *    sanitising, the render must hold no red. A canary that cannot show up even
 *    unsanitised proves nothing, so the test first renders an unsanitised
 *    positive control and skips itself when that control stays blank.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';

const FORBIDDEN_ELEMENTS = new Set(['use', 'script', 'foreignobject', 'iframe', 'object', 'embed', 'animate', 'set', 'animatetransform']);

// Built at module load: the generators below embed these in their vectors.
const canaryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'svg-canary-'));
const canaryPng = await sharp({ create: { width: 20, height: 20, channels: 3, background: { r: 255, g: 0, b: 0 } } })
  .png()
  .toBuffer();
fs.writeFileSync(path.join(canaryDir, 'red.png'), canaryPng);

afterAll(() => {
  fs.rmSync(canaryDir, { recursive: true, force: true });
});

const sanitize = (markup: string) => sanitizeSvg(Buffer.from(markup, 'utf8')).toString('utf8');

/** Parse as XML, the way librsvg does. Null when the text is not well-formed. */
function parseXml(markup: string): Document | null {
  try {
    return new JSDOM(markup, { contentType: 'image/svg+xml' }).window.document;
  } catch {
    return null;
  }
}

function expectNoResourceConstruct(output: string) {
  // Namespace declarations are identifiers, not references.
  const withoutXmlns = output.replace(/\sxmlns(?::[\w.-]+)?=(?:"[^"]*"|'[^']*')/g, '');
  expect(withoutXmlns).not.toMatch(/https?:|file:|data:|ftp:|javascript:/i);
  expect(output).not.toMatch(/<!DOCTYPE|<!ENTITY|<\?xml-stylesheet|@import/i);
  for (const match of withoutXmlns.matchAll(/url\(\s*(['"]?)([^)'"]*)\1\s*\)/gi)) {
    expect(match[2].trim().startsWith('#')).toBe(true);
  }

  const document = parseXml(output);
  if (!document) return;
  const walk = (node: Node) => {
    expect(node.nodeType, 'processing instruction or DOCTYPE in output').not.toBe(7);
    expect(node.nodeType, 'DOCTYPE in output').not.toBe(10);
    if (node.nodeType === 1) {
      const element = node as Element;
      expect(FORBIDDEN_ELEMENTS.has(element.localName.toLowerCase()), `<${element.localName}>`).toBe(false);
      for (const attr of Array.from(element.attributes)) {
        // Any namespace and any prefix: a custom prefix bound to xlink counts.
        expect(attr.localName.toLowerCase(), `attribute ${attr.name}`).not.toBe('href');
        expect(attr.name.toLowerCase(), `attribute ${attr.name}`).not.toBe('xml:base');
        expect(attr.localName.toLowerCase(), `attribute ${attr.name}`).not.toBe('src');
      }
    }
    node.childNodes.forEach(walk);
  };
  walk(document);
}

// ── Generators ───────────────────────────────────────────────────────

const prefixArb = fc.constantFrom('xlink', 'q', 'a1', 'XLINK', 'x', 'ns_1', 'svg');
const referenceElementArb = fc.constantFrom('image', 'use', 'a', 'feImage', 'pattern', 'tref', 'script', 'foreignObject', 'rect');
const hrefAttrArb = fc.constantFrom('href', 'HREF', 'Href');

function targets(): fc.Arbitrary<string> {
  const dataUri = `data:image/png;base64,${canaryPng.toString('base64')}`;
  return fc.constantFrom(
    dataUri,
    `file://${canaryDir}/red.png`,
    `${canaryDir}/red.png`,
    'red.png',
    'https://evil.example/x.svg#a',
    '//evil.example/x.png',
    '#frag',
  );
}

/** One reference to the canary, built from a namespace-prefix trick. */
const referenceArb: fc.Arbitrary<{ declaration: string; markup: string }> = fc
  .tuple(prefixArb, referenceElementArb, hrefAttrArb, targets(), fc.boolean(), fc.boolean())
  .map(([prefix, element, hrefName, target, declareOnElement, useBase]) => {
    const declaration = `xmlns:${prefix}="${XLINK_NS}"`;
    const base = useBase ? ` xml:base="file://${canaryDir}/"` : '';
    const attrs = `${prefix}:${hrefName}="${target}" ${hrefName}="${target}"${base} width="100" height="100"`;
    return declareOnElement
      ? { declaration: '', markup: `<${element} ${declaration} ${attrs}/>` }
      : { declaration, markup: `<${element} ${attrs}/>` };
  });

/** What can precede or wrap the root: PIs, DOCTYPE with entities, comments. */
const prologArb = fc.constantFrom(
  '',
  `<?xml version="1.0"?>`,
  `<?xml-stylesheet type="text/css" href="file://${'${DIR}'}/x.css"?>`,
  `<?xml-stylesheet href="https://evil.example/a.css"?>`,
  `<!DOCTYPE svg SYSTEM "file://\${DIR}/x.dtd">`,
  `<!DOCTYPE svg [<!ENTITY e "\${PNG}">]>`,
  `<!DOCTYPE svg [<!ENTITY % p SYSTEM "file://\${DIR}/p.dtd"> %p;]>`,
  `<!-- <?xml-stylesheet href="https://evil.example/a.css"?> -->`,
);

const documentArb: fc.Arbitrary<string> = fc
  .tuple(prologArb, fc.array(referenceArb, { minLength: 1, maxLength: 4 }), fc.boolean())
  .map(([prolog, references, entityBody]) => {
    const png = `data:image/png;base64,${canaryPng.toString('base64')}`;
    const fill = (s: string) => s.replaceAll('${DIR}', canaryDir).replaceAll('${PNG}', png);
    const declarations = [...new Set(references.map((r) => r.declaration).filter(Boolean))].join(' ');
    const body = references.map((r) => r.markup).join('') + (entityBody ? '&e;' : '');
    return `${fill(prolog)}<svg xmlns="${SVG_NS}" ${declarations} width="100" height="100">${body}<rect width="10" height="10" fill="#00f"/></svg>`;
  });

const NUM_RUNS = 300;
const SEED = 0x8919;

// ── Properties ───────────────────────────────────────────────────────

describe('sanitizeSvg fuzz: no construct can name a resource', () => {
  it('leaves no href, xml:base, processing instruction, DOCTYPE or external URL in the output', () => {
    fc.assert(
      fc.property(documentArb, (markup) => {
        expectNoResourceConstruct(sanitize(markup));
      }),
      { numRuns: NUM_RUNS, seed: SEED },
    );
  });

  it('is idempotent: sanitising the output changes nothing', () => {
    fc.assert(
      fc.property(documentArb, (markup) => {
        const once = sanitize(markup);
        expect(sanitize(once)).toBe(once);
      }),
      { numRuns: NUM_RUNS, seed: SEED },
    );
  });

  it('either yields well-formed XML or is refused by the renderer, never drawn from malformed text', async () => {
    await fc.assert(
      fc.asyncProperty(documentArb, async (markup) => {
        const output = sanitize(markup);
        if (parseXml(output)) return;
        await expect(renderLogoPng(Buffer.from(output), 'image/svg+xml', 64)).rejects.toThrow();
      }),
      { numRuns: 60, seed: SEED },
    );
  });

  // Named vectors from the #8916 review, so a regression names its cause.
  const dataUri = () => `data:image/png;base64,${canaryPng.toString('base64')}`;
  it.each([
    ['custom prefix bound to the xlink namespace', () => `<svg xmlns="${SVG_NS}" xmlns:q="${XLINK_NS}" width="100" height="100"><image q:href="${dataUri()}" width="100" height="100"/></svg>`],
    ['xml:base with a relative href', () => `<svg xmlns="${SVG_NS}" xml:base="file://${canaryDir}/" width="100" height="100"><image href="red.png" width="100" height="100"/></svg>`],
    ['xml-stylesheet processing instruction', () => `<?xml-stylesheet type="text/css" href="https://evil.example/a.css"?><svg xmlns="${SVG_NS}" width="100" height="100"><rect width="10" height="10"/></svg>`],
    ['internal entity holding a data URI', () => `<!DOCTYPE svg [<!ENTITY e "${dataUri()}">]><svg xmlns="${SVG_NS}" xmlns:xlink="${XLINK_NS}" width="100" height="100"><image xlink:href="&e;" width="100" height="100"/></svg>`],
    ['internal entity holding markup', () => `<!DOCTYPE svg [<!ENTITY e "<image href='file://${canaryDir}/red.png' width='100' height='100'/>">]><svg xmlns="${SVG_NS}" width="100" height="100">&e;</svg>`],
    ['external DTD', () => `<!DOCTYPE svg SYSTEM "file://${canaryDir}/x.dtd"><svg xmlns="${SVG_NS}" width="100" height="100"><rect width="10" height="10"/></svg>`],
  ])('named vector: %s', (_name, build) => {
    expectNoResourceConstruct(sanitize(build()));
  });
});

describe('sanitizeSvg fuzz: render canary', () => {
  const countRed = async (png: Buffer): Promise<number> => {
    const raw = await sharp(png).ensureAlpha().raw().toBuffer();
    let red = 0;
    for (let i = 0; i < raw.length; i += 4) {
      if (raw[i] > 200 && raw[i + 1] < 60 && raw[i + 2] < 60 && raw[i + 3] > 200) red++;
    }
    return red;
  };

  it('draws no nested image after sanitising', async (ctx) => {
    // Positive control: the canary, unsanitised, in the plainest form. If this
    // renderer build does not load nested images, the property below would
    // pass for any sanitiser, so say so and skip.
    const control = `<svg xmlns="${SVG_NS}" xmlns:xlink="${XLINK_NS}" width="100" height="100"><image xlink:href="data:image/png;base64,${canaryPng.toString('base64')}" width="100" height="100"/></svg>`;
    const controlRender = await renderLogoPng(Buffer.from(control), 'image/svg+xml', 64);
    if ((await countRed(controlRender)) === 0) {
      ctx.skip('this renderer build does not load nested images, so the canary cannot show up');
      return;
    }

    await fc.assert(
      fc.asyncProperty(documentArb, async (markup) => {
        const output = Buffer.from(sanitize(markup));
        let png: Buffer;
        try {
          png = await renderLogoPng(output, 'image/svg+xml', 64);
        } catch {
          return; // refused: nothing drawn
        }
        expect(await countRed(png)).toBe(0);
      }),
      { numRuns: 60, seed: SEED },
    );
  });
});
