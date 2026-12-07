'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const assetsBuilder = require('../scripts/build-assets');

const ROOT = path.resolve(__dirname, '..');
const ASSETS_DIR = path.join(ROOT, 'assets');

function findSvgFilesRecursive(dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...findSvgFilesRecursive(full));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.svg')) {
      results.push(full);
    }
  }
  return results.sort();
}

/**
 * Independent strict pure-Node XML parser/validator for SVG files.
 * Returns parsed element records ({ tag, attrs }) for downstream security & attribute checks.
 */
function parseAndValidateSvgXml(raw, label) {
  assert.equal(typeof raw, 'string', `${label}: SVG must be a string`);
  const src = raw.trim();
  assert.ok(src.length > 0, `${label}: SVG must not be empty`);
  assert.equal(/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(src), false, `${label}: illegal XML control character`);

  const validEntityRe = /^&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/;
  const xmlNameRe = /^[A-Za-z_][A-Za-z0-9_.:-]*$/;
  const elements = [];
  const stack = [];
  let rootCount = 0;
  let pos = 0;

  function checkEntities(text, where) {
    let idx = text.indexOf('&');
    while (idx !== -1) {
      const m = validEntityRe.exec(text.slice(idx));
      assert.ok(m, `${label}: unescaped '&' in ${where}`);
      idx = text.indexOf('&', idx + m[0].length);
    }
  }

  while (pos < src.length) {
    if (src[pos] === '<') {
      if (src.startsWith('<!--', pos)) {
        const end = src.indexOf('-->', pos + 4);
        assert.notEqual(end, -1, `${label}: unclosed XML comment`);
        const commentBody = src.slice(pos + 4, end);
        assert.equal(commentBody.includes('--'), false, `${label}: '--' forbidden inside XML comment`);
        assert.equal(commentBody.endsWith('-'), false, `${label}: XML comment cannot end with '--->'`);
        pos = end + 3;
        continue;
      }

      assert.equal(src.startsWith('<!', pos), false, `${label}: unexpected <! declaration`);
      assert.equal(src.startsWith('<?', pos), false, `${label}: unexpected <? processing instruction`);

      if (src[pos + 1] === '/') {
        const closeIdx = src.indexOf('>', pos + 2);
        assert.notEqual(closeIdx, -1, `${label}: unclosed closing tag`);
        const closeName = src.slice(pos + 2, closeIdx).replace(/\s+$/, '');
        assert.match(closeName, xmlNameRe, `${label}: invalid closing tag name "${closeName}"`);
        assert.ok(stack.length > 0, `${label}: unexpected closing tag </${closeName}>`);
        const expected = stack.pop();
        assert.equal(closeName, expected, `${label}: mismatched closing tag </${closeName}> (expected </${expected}>)`);
        pos = closeIdx + 1;
        continue;
      }

      let cur = pos + 1;
      while (cur < src.length && !/[\s/>]/.test(src[cur])) cur++;
      const tag = src.slice(pos + 1, cur);
      assert.match(tag, xmlNameRe, `${label}: invalid opening tag name "${tag}"`);

      if (stack.length === 0) {
        rootCount++;
        assert.equal(rootCount, 1, `${label}: multiple root elements`);
        assert.equal(tag, 'svg', `${label}: root element must be <svg>`);
      }

      const attrs = Object.create(null);
      let selfClosing = false;
      let closed = false;

      while (cur < src.length) {
        const wsStart = cur;
        while (cur < src.length && /\s/.test(src[cur])) cur++;
        assert.ok(cur < src.length, `${label}: unclosed start tag <${tag}>`);

        if (src[cur] === '>') {
          closed = true;
          cur++;
          break;
        }
        if (src[cur] === '/' && src[cur + 1] === '>') {
          selfClosing = true;
          closed = true;
          cur += 2;
          break;
        }

        assert.ok(cur > wsStart, `${label}: missing whitespace before attribute on <${tag}>`);
        const nameStart = cur;
        while (cur < src.length && !/[\s=/>]/.test(src[cur])) cur++;
        const attrName = src.slice(nameStart, cur);
        assert.match(attrName, xmlNameRe, `${label}: invalid attribute name "${attrName}" on <${tag}>`);
        assert.equal(
          Object.prototype.hasOwnProperty.call(attrs, attrName),
          false,
          `${label}: duplicate attribute "${attrName}" on <${tag}>`
        );

        while (cur < src.length && /\s/.test(src[cur])) cur++;
        assert.equal(src[cur], '=', `${label}: missing '=' for attribute "${attrName}" on <${tag}>`);
        cur++;
        while (cur < src.length && /\s/.test(src[cur])) cur++;
        const quote = src[cur];
        assert.ok(quote === '"' || quote === "'", `${label}: attribute "${attrName}" on <${tag}> must be quoted`);
        cur++;

        const valStart = cur;
        while (cur < src.length && src[cur] !== quote) {
          assert.notEqual(src[cur], '<', `${label}: unescaped '<' in attribute "${attrName}" on <${tag}>`);
          cur++;
        }
        assert.ok(cur < src.length, `${label}: unterminated attribute "${attrName}" on <${tag}>`);
        const attrVal = src.slice(valStart, cur);
        checkEntities(attrVal, `attribute "${attrName}" on <${tag}>`);
        attrs[attrName] = attrVal;
        cur++;
      }

      assert.equal(closed, true, `${label}: start tag <${tag}> never closed`);
      elements.push({ tag, attrs });
      if (!selfClosing) {
        stack.push(tag);
      }
      pos = cur;
      continue;
    }

    const nextTag = src.indexOf('<', pos);
    const textEnd = nextTag === -1 ? src.length : nextTag;
    const text = src.slice(pos, textEnd);
    if (stack.length === 0) {
      assert.equal(text.trim(), '', `${label}: unexpected text outside root <svg>`);
    }
    assert.equal(text.includes(']]>'), false, `${label}: forbidden ']]>' in text content`);
    checkEntities(text, 'text content');
    pos = textEnd;
  }

  assert.equal(rootCount, 1, `${label}: expected single <svg> root element`);
  assert.equal(stack.length, 0, `${label}: unclosed tag(s): ${stack.join(', ')}`);
  return elements;
}

test('assets/**/*.svg: dynamic discovery, strict XML well-formedness & security invariants', () => {
  const svgFiles = findSvgFilesRecursive(ASSETS_DIR);
  assert.ok(svgFiles.length >= 21, `expected >= 21 SVG files under assets/, found ${svgFiles.length}`);

  const allowedXmlnsUrls = new Set([
    'http://www.w3.org/2000/svg',
    'http://www.w3.org/1999/xlink',
  ]);

  for (const fullPath of svgFiles) {
    const rel = path.relative(ROOT, fullPath);
    const raw = fs.readFileSync(fullPath, 'utf8');

    // 1. Both build-assets validator AND independent parser must accept every SVG
    assert.doesNotThrow(() => assetsBuilder.assertValidSvgXml(raw, rel), `${rel} failed assertValidSvgXml`);
    const elements = parseAndValidateSvgXml(raw, rel);
    assert.ok(elements.length > 0, `${rel}: parsed zero SVG elements`);
    assert.equal(elements[0].tag, 'svg', `${rel}: first element must be <svg>`);
    assert.equal(elements[0].attrs.xmlns, 'http://www.w3.org/2000/svg', `${rel}: missing SVG xmlns`);

    // 2. Security invariants (DOM-level + raw text checks)
    assert.equal(/<script\b/i.test(raw), false, `${rel}: <script> is forbidden`);
    assert.equal(/<foreignObject\b/i.test(raw), false, `${rel}: <foreignObject> is forbidden`);
    assert.equal(/javascript\s*:/i.test(raw), false, `${rel}: javascript: URI is forbidden`);
    assert.equal(/\son[a-z]+\s*=/i.test(raw), false, `${rel}: inline on*= event handler is forbidden`);

    for (const el of elements) {
      const lowerTag = el.tag.toLowerCase();
      assert.notEqual(lowerTag, 'script', `${rel}: <script> element is forbidden`);
      assert.notEqual(lowerTag, 'foreignobject', `${rel}: <foreignObject> element is forbidden`);

      for (const [attrName, attrVal] of Object.entries(el.attrs)) {
        assert.equal(/^on/i.test(attrName), false, `${rel}: inline handler attribute "${attrName}" is forbidden`);
        assert.equal(/javascript\s*:/i.test(attrVal), false, `${rel}: javascript: URI in "${attrName}" is forbidden`);

        if (/https?:\/\//i.test(attrVal)) {
          assert.ok(
            /^xmlns(?::[A-Za-z_][\w.-]*)?$/.test(attrName) && allowedXmlnsUrls.has(attrVal),
            `${rel}: external http(s) URL forbidden outside xmlns (${attrName}="${attrVal}")`
          );
        }

        if (attrName === 'font-family') {
          if (attrVal.includes('monospace')) {
            assert.ok(attrVal.includes('Liberation Mono') && attrVal.includes('DejaVu Sans Mono'), `${rel}: mono font missing Linux fallbacks`);
            assert.ok(attrVal.includes('Consolas') && attrVal.includes('Courier New'), `${rel}: mono font missing Windows fallbacks`);
          } else if (attrVal.includes('serif') && !attrVal.includes('sans-serif')) {
            assert.ok(attrVal.includes('Liberation Serif') && attrVal.includes('DejaVu Serif'), `${rel}: serif font missing Linux fallbacks`);
          } else if (attrVal.includes('sans-serif')) {
            assert.ok(attrVal.includes('Liberation Sans') && attrVal.includes('DejaVu Sans'), `${rel}: sans font missing Linux fallbacks`);
            assert.ok(attrVal.includes('Roboto') && attrVal.includes('Segoe UI'), `${rel}: sans font missing cross-platform fallbacks`);
          }
        }
      }
    }

    // Raw text check: zero http(s):// outside standard xmlns attributes
    const withoutXmlns = raw
      .replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '')
      .replace(/xmlns:xlink="http:\/\/www\.w3\.org\/1999\/xlink"/g, '');
    assert.equal(/https?:\/\//i.test(withoutXmlns), false, `${rel}: external http(s) URL detected outside xmlns`);
  }
});

test('escapeXml: escapes &, <, >, ", single-quote and handles edge inputs', () => {
  assert.equal(
    assetsBuilder.escapeXml(`A & B <tag attr="x" alt='y'>`),
    'A &amp; B &lt;tag attr=&quot;x&quot; alt=&apos;y&apos;&gt;'
  );
  assert.equal(assetsBuilder.escapeXml(''), '');
  assert.equal(assetsBuilder.escapeXml(null), '');
  assert.equal(assetsBuilder.escapeXml(undefined), '');
  assert.equal(assetsBuilder.escapeXml(42), '42');
  assert.equal(assetsBuilder.escapeXml('P>=0.01 & CI<=95%'), 'P&gt;=0.01 &amp; CI&lt;=95%');
});

test('assertValidSvgXml: rejects malformed XML comments, entities, attributes, and unbalanced tags', () => {
  const valid = '<svg xmlns="http://www.w3.org/2000/svg"><!-- valid comment --><text>A &amp; B &#65; &#x42;</text><rect x="0" y="0"/></svg>';
  assert.equal(assetsBuilder.assertValidSvgXml(valid, 'valid-sample'), valid);

  const invalidCases = [
    ['double hyphen in comment', '<svg><!-- Confidence-Interval Caliper [---*---] --></svg>', /--/],
    ['triple hyphen comment close', '<svg><!-- bad ---></svg>', /--->/],
    ['unclosed comment', '<svg><!-- never closed</svg>', /unclosed XML comment/],
    ['unescaped ampersand in text', '<svg><text>A & B</text></svg>', /unescaped '&'/],
    ['unescaped ampersand in attr', '<svg><rect aria-label="A & B"/></svg>', /unescaped '&'/],
    ['unknown named entity', '<svg><text>A &nbsp; B</text></svg>', /unescaped '&'/],
    ['unescaped < in attribute', '<svg><rect aria-label="a < b"/></svg>', /unescaped '<'/],
    ['mismatched closing tag', '<svg><g><rect/></svg>', /mismatched closing tag/],
    ['unclosed inner tag', '<svg><g><rect/></g><text></svg>', /mismatched closing tag|unclosed/],
    ['duplicate attribute', '<svg><rect x="1" x="2"/></svg>', /duplicate attribute/],
    ['unquoted attribute', '<svg><rect x=1/></svg>', /unquoted attribute/],
    ['missing whitespace between attrs', '<svg><rect x="1"y="2"/></svg>', /missing whitespace/],
    ['missing root svg start', '<div><svg></svg></div>', /must start with <svg/],
    ['missing closing </svg>', '<svg><rect/>', /end with <\/svg>/],
    ['multiple root elements', '<svg></svg><svg></svg>', /multiple root elements/],
    ['illegal XML control char', '<svg><text>\x07</text></svg>', /control character/],
    ['CDATA close sequence in text', '<svg><text>foo]]>bar</text></svg>', /]]>/],
    ['empty string', '', /non-empty string/],
  ];

  for (const [name, payload, expectedErr] of invalidCases) {
    assert.throws(
      () => assetsBuilder.assertValidSvgXml(payload, name),
      expectedErr,
      `assertValidSvgXml must reject: ${name}`
    );
  }
});

test('encodeIcns: throws descriptive Error when required icon size is missing', () => {
  assert.throws(
    () => assetsBuilder.encodeIcns(null),
    /encodeIcns requires a Map/
  );
  const partialMap = new Map([[16, Buffer.from([1, 2, 3])]]);
  assert.throws(
    () => assetsBuilder.encodeIcns(partialMap),
    /encodeIcns missing required PNG buffer for size 32 \(icp5\)/
  );
});

test('SVG generator parity: build*Svg() outputs match all 21 committed assets/*.svg verbatim', () => {
  const expectedMap = [
    ['assets/logo.svg', assetsBuilder.buildEmblemSvg('dana', 'light')],
    ['assets/logo-dark.svg', assetsBuilder.buildEmblemSvg('dana', 'dark')],
    ['assets/dana.svg', assetsBuilder.buildEmblemSvg('dana', 'light')],
    ['assets/dana-dark.svg', assetsBuilder.buildEmblemSvg('dana', 'dark')],
    ['assets/dave.svg', assetsBuilder.buildEmblemSvg('dave', 'light')],
    ['assets/dave-dark.svg', assetsBuilder.buildEmblemSvg('dave', 'dark')],
    ['assets/hero.svg', assetsBuilder.buildHeroSvg('light')],
    ['assets/hero-dark.svg', assetsBuilder.buildHeroSvg('dark')],
    ['assets/badge.svg', assetsBuilder.buildBadgeSvg('dana', 'light')],
    ['assets/badge-dark.svg', assetsBuilder.buildBadgeSvg('dana', 'dark')],
    ['assets/badge-dave.svg', assetsBuilder.buildBadgeSvg('dave', 'light')],
    ['assets/badge-dave-dark.svg', assetsBuilder.buildBadgeSvg('dave', 'dark')],
    ...assetsBuilder.SEAL_TARGETS.map(([base, persona, scheme]) => [
      `${base}.svg`,
      assetsBuilder.buildSealSvg(persona, scheme),
    ]),
  ];

  for (const [rel, generated] of expectedMap) {
    const onDisk = fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
    assert.equal(onDisk, generated, `${rel} is out of sync with scripts/build-assets.js (run --svg-only)`);
  }

  // Verify duplicate (MeasureUp) in emblem <title> is eliminated
  for (const rel of ['assets/logo.svg', 'assets/logo-dark.svg', 'assets/dana.svg', 'assets/dana-dark.svg', 'assets/dave.svg', 'assets/dave-dark.svg']) {
    const onDisk = fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
    const titleMatch = onDisk.match(/<title>([^<]+)<\/title>/);
    assert.ok(titleMatch, `${rel}: missing <title>`);
    const occurrences = titleMatch[1].match(/MeasureUp/g) || [];
    assert.equal(occurrences.length, 1, `${rel}: <title> must not duplicate MeasureUp: "${titleMatch[1]}"`);
  }
});

test('decodePng & canonical serrated seals: verify 512x512 dimensions, transparent outer canvas, light-identity polarity & exact PNG/SVG parity', () => {
  const sampleRgba = new Uint8Array([
    15, 118, 110, 255, 2, 132, 199, 128,
    55, 48, 163, 255, 0, 0, 0, 0,
  ]);
  const encoded = assetsBuilder.encodePng(2, 2, sampleRgba);
  const decoded = assetsBuilder.decodePng(encoded);
  assert.equal(decoded.width, 2);
  assert.equal(decoded.height, 2);
  assert.deepEqual(Array.from(decoded.rgba), Array.from(sampleRgba));

  for (const persona of ['dana', 'dave']) {
    const portrait = assetsBuilder.loadPersonaPortrait(persona);
    assert.ok(portrait && portrait.width > 100 && portrait.height > 100, `missing decoded portrait for ${persona}`);
  }

  for (const rel of ['assets/badge.png', 'assets/badge-dark.png', 'assets/badge-dave.png', 'assets/badge-dave-dark.png']) {
    const img = assetsBuilder.decodePng(fs.readFileSync(path.join(ROOT, rel)));
    assert.equal(img.width, 912, `${rel} width must be 912`);
    assert.equal(img.height, 56, `${rel} height must be 56`);
  }

  const sealBuffers = new Map();
  for (const [base] of assetsBuilder.SEAL_TARGETS) {
    const pngRel = `${base}.png`;
    const svgRel = `${base}.svg`;
    const pngBuf = fs.readFileSync(path.join(ROOT, pngRel));
    sealBuffers.set(base, pngBuf);

    const img = assetsBuilder.decodePng(pngBuf);
    assert.equal(img.width, 512, `${pngRel} width must be 512`);
    assert.equal(img.height, 512, `${pngRel} height must be 512`);

    // Transparent outer canvas outside serrated rosette (all 4 corners alpha === 0)
    const corners = [
      [0, 0],
      [511, 0],
      [0, 511],
      [511, 511],
    ];
    for (const [cx, cy] of corners) {
      const alpha = img.rgba[(cy * 512 + cx) * 4 + 3];
      assert.equal(alpha, 0, `${pngRel} corner (${cx},${cy}) must be transparent (alpha=0), got ${alpha}`);
    }

    // Exact PNG/SVG parity: SVG has viewBox="0 0 512 512" width="512" height="512" and wraps exact PNG bytes
    const svgRaw = fs.readFileSync(path.join(ROOT, svgRel), 'utf8');
    assert.match(svgRaw, /viewBox="0 0 512 512"/, `${svgRel} must declare viewBox="0 0 512 512"`);
    assert.match(svgRaw, /width="512"/, `${svgRel} must declare width="512"`);
    assert.match(svgRaw, /height="512"/, `${svgRel} must declare height="512"`);
    const b64Match = svgRaw.match(/<image href="data:image\/png;base64,([A-Za-z0-9+/=]+)" x="0" y="0" width="512" height="512"\/>/);
    assert.ok(b64Match, `${svgRel} must embed exact 512x512 lossless PNG via <image>`);
    assert.equal(
      Buffer.compare(Buffer.from(b64Match[1], 'base64'), pngBuf),
      0,
      `${svgRel} embedded PNG payload must match ${pngRel} byte-for-byte`
    );
  }

  // Light-identity & dual-variant naming/polarity contract
  assert.equal(Buffer.compare(sealBuffers.get('assets/seal'), sealBuffers.get('assets/seal-light')), 0, 'assets/seal.png must equal assets/seal-light.png (Light-identity default)');
  assert.equal(Buffer.compare(sealBuffers.get('assets/seal'), sealBuffers.get('assets/seal-dana')), 0, 'assets/seal.png must equal assets/seal-dana.png');
  assert.equal(Buffer.compare(sealBuffers.get('assets/seal'), sealBuffers.get('assets/seal-dana-light')), 0, 'assets/seal.png must equal assets/seal-dana-light.png');
  assert.equal(Buffer.compare(sealBuffers.get('assets/seal-dark'), sealBuffers.get('assets/seal-dana-dark')), 0, 'assets/seal-dark.png must equal assets/seal-dana-dark.png');
  assert.equal(Buffer.compare(sealBuffers.get('assets/seal-dave'), sealBuffers.get('assets/seal-dave-light')), 0, 'assets/seal-dave.png must equal assets/seal-dave-light.png');
  assert.notEqual(Buffer.compare(sealBuffers.get('assets/seal-light'), sealBuffers.get('assets/seal-dark')), 0, 'light and dark Dana seals must differ');
  assert.notEqual(Buffer.compare(sealBuffers.get('assets/seal-dave-light'), sealBuffers.get('assets/seal-dave-dark')), 0, 'light and dark Dave seals must differ');
});
