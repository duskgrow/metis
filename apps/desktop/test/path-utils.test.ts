import assert from "node:assert/strict";
import test from "node:test";
import {
  IMAGE_FILE_EXTENSIONS,
  RASTER_IMAGE_FILE_EXTENSIONS,
  dirnamePosixOrHost,
  getFileExtension,
  isImageFilePath,
  isRasterImageFilePath,
  isSvgFilePath,
  parseFileReferenceHref,
  parseInlineCodeFileRef,
  parseUserPathInput,
  resolveFileRefForWorkspace,
} from "../renderer/bridge/path-utils.ts";
import {
  buildSafeImageDataUrlFromMedia,
  sanitizeSvgForImage,
} from "../renderer/bridge/svg-sanitize.ts";

test("resolveFileRefForWorkspace resolves relative paths against workspace-relative and external baseDir", () => {
  // Workspace .md at docs/architecture.md (baseDir: "docs", workspaceCwd: "/repo")
  assert.deepEqual(
    resolveFileRefForWorkspace("decisions/0002.md", "/repo", {
      baseDir: "docs",
    }),
    { kind: "workspace", relativePath: "docs/decisions/0002.md" },
  );
  assert.deepEqual(
    resolveFileRefForWorkspace("../pnpm-workspace.yaml", "/repo", {
      baseDir: "docs",
    }),
    { kind: "workspace", relativePath: "pnpm-workspace.yaml" },
  );
  assert.deepEqual(
    resolveFileRefForWorkspace("../../outside.md", "/repo", {
      baseDir: "docs",
    }),
    { kind: "external", localPath: "/outside.md" },
  );
  // Absolute path ignores baseDir
  assert.deepEqual(
    resolveFileRefForWorkspace("/repo/README.md", "/repo", {
      baseDir: "docs",
    }),
    { kind: "workspace", relativePath: "README.md" },
  );
  assert.deepEqual(
    resolveFileRefForWorkspace("/other/file.md", "/repo", {
      baseDir: "docs",
    }),
    { kind: "external", localPath: "/other/file.md" },
  );
  // Tilde path ignores baseDir
  assert.deepEqual(
    resolveFileRefForWorkspace("~/notes.md", "/repo", {
      baseDir: "docs",
    }),
    { kind: "external", localPath: "~/notes.md" },
  );

  // Root-level .md (baseDir "" or "." or "./") resolves against workspaceCwd
  for (const rootBase of ["", ".", "./", null, undefined]) {
    assert.deepEqual(
      resolveFileRefForWorkspace("docs/guide.md", "/repo", {
        baseDir: rootBase,
      }),
      { kind: "workspace", relativePath: "docs/guide.md" },
    );
  }

  // External .md at /tmp/notes/spec.md (baseDir: "/tmp/notes", workspaceCwd: "/tmp/repo")
  assert.deepEqual(
    resolveFileRefForWorkspace("./diagram.png", "/tmp/repo", {
      baseDir: "/tmp/notes",
    }),
    { kind: "external", localPath: "/tmp/notes/diagram.png" },
  );
  // Relative link from external .md landing inside workspaceCwd promotes to workspace ref
  assert.deepEqual(
    resolveFileRefForWorkspace("../repo/README.md", "/tmp/repo", {
      baseDir: "/tmp/notes",
    }),
    { kind: "workspace", relativePath: "README.md" },
  );

  // Tilde baseDir (external file opened via ~/notes/spec.md)
  assert.deepEqual(
    resolveFileRefForWorkspace("./diagram.png", "/repo", {
      baseDir: "~/notes",
    }),
    { kind: "external", localPath: "~/notes/diagram.png" },
  );
  assert.deepEqual(
    resolveFileRefForWorkspace("../other.md", "/repo", {
      baseDir: "~/notes",
    }),
    { kind: "external", localPath: "~/other.md" },
  );

  // Windows drive paths with relative and absolute baseDir
  assert.deepEqual(
    resolveFileRefForWorkspace("..\\README.md", "C:\\Users\\dev\\repo", {
      baseDir: "docs\\guides",
    }),
    { kind: "workspace", relativePath: "docs/README.md" },
  );
  assert.deepEqual(
    resolveFileRefForWorkspace("./img.png", "C:\\Users\\dev\\repo", {
      baseDir: "D:\\Shared\\Notes",
    }),
    { kind: "external", localPath: "D:/Shared/Notes/img.png" },
  );
  assert.deepEqual(
    resolveFileRefForWorkspace("..\\repo\\src\\index.ts", "C:\\Users\\dev\\repo", {
      baseDir: "C:\\Users\\dev\\notes",
    }),
    { kind: "workspace", relativePath: "src/index.ts" },
  );
  assert.deepEqual(
    resolveFileRefForWorkspace("repo\\README.md", "C:\\repo", {
      baseDir: "C:\\",
    }),
    { kind: "workspace", relativePath: "README.md" },
  );

  // Relative baseDir without workspaceCwd
  assert.deepEqual(
    resolveFileRefForWorkspace("img.png", undefined, { baseDir: "docs/guides" }),
    { kind: "workspace", relativePath: "docs/guides/img.png" },
  );
  assert.deepEqual(
    resolveFileRefForWorkspace("../../outside.md", undefined, { baseDir: "docs" }),
    { kind: "external", localPath: "../outside.md" },
  );
});

test("dirnamePosixOrHost handles POSIX, Windows drive, UNC, tilde, and relative paths", () => {
  assert.equal(dirnamePosixOrHost("docs/architecture.md"), "docs");
  assert.equal(dirnamePosixOrHost("docs/guides/intro.md"), "docs/guides");
  assert.equal(dirnamePosixOrHost("README.md"), "");
  assert.equal(dirnamePosixOrHost("./README.md"), "");
  assert.equal(dirnamePosixOrHost("./docs/intro.md"), "docs");
  assert.equal(dirnamePosixOrHost("/Users/me/notes/spec.md"), "/Users/me/notes");
  assert.equal(dirnamePosixOrHost("/spec.md"), "/");
  assert.equal(dirnamePosixOrHost("/"), "/");
  assert.equal(
    dirnamePosixOrHost("C:\\Users\\me\\notes\\spec.md"),
    "C:\\Users\\me\\notes",
  );
  assert.equal(dirnamePosixOrHost("C:\\spec.md"), "C:\\");
  assert.equal(dirnamePosixOrHost("C:/Users/me/notes/spec.md"), "C:/Users/me/notes");
  assert.equal(dirnamePosixOrHost("C:/spec.md"), "C:/");
  assert.equal(
    dirnamePosixOrHost("\\\\server\\share\\dir\\file.md"),
    "\\\\server\\share\\dir",
  );
  assert.equal(
    dirnamePosixOrHost("\\\\server\\share\\file.md"),
    "\\\\server\\share",
  );
  assert.equal(dirnamePosixOrHost("~/notes/spec.md"), "~/notes");
  assert.equal(dirnamePosixOrHost("~/spec.md"), "~");
  assert.equal(dirnamePosixOrHost("~"), "~");
  assert.equal(dirnamePosixOrHost(""), "");
});

test("double percent-decoding regression: literal %20 and %25 filenames round-trip intact", () => {
  // Markdown href encoding a filename literally named `foo%20bar.md` is `foo%2520bar.md`
  const parsedEncodedPercent = parseFileReferenceHref("docs/foo%2520bar.md");
  assert.deepEqual(parsedEncodedPercent, { rawPath: "docs/foo%20bar.md" });
  assert.deepEqual(
    resolveFileRefForWorkspace(parsedEncodedPercent.rawPath, "/repo"),
    { kind: "workspace", relativePath: "docs/foo%20bar.md" },
  );

  // Markdown href with URL-encoded space decodes ONCE to space
  const parsedSpace = parseFileReferenceHref("docs/my%20file.md");
  assert.deepEqual(parsedSpace, { rawPath: "docs/my file.md" });
  assert.deepEqual(resolveFileRefForWorkspace(parsedSpace.rawPath, "/repo"), {
    kind: "workspace",
    relativePath: "docs/my file.md",
  });

  // Direct file:// URL decodes ONCE (both %20 -> space and %2520 -> %20)
  assert.deepEqual(
    resolveFileRefForWorkspace("file:///repo/my%20file.md", "/repo"),
    { kind: "workspace", relativePath: "my file.md" },
  );
  assert.deepEqual(
    resolveFileRefForWorkspace("file:///repo/foo%2520bar.md", "/repo"),
    { kind: "workspace", relativePath: "foo%20bar.md" },
  );

  // Literal non-file:// paths containing %20 or %25 are NOT percent-decoded again
  assert.deepEqual(resolveFileRefForWorkspace("my%20file.md", "/repo"), {
    kind: "workspace",
    relativePath: "my%20file.md",
  });
  assert.deepEqual(resolveFileRefForWorkspace("100%25_real.md", "/repo"), {
    kind: "workspace",
    relativePath: "100%25_real.md",
  });

  // Inline code ref and user path input with literal %20 stay intact
  const inlineRef = parseInlineCodeFileRef("docs/foo%20bar.md");
  assert.deepEqual(inlineRef, { rawPath: "docs/foo%20bar.md" });
  assert.deepEqual(resolveFileRefForWorkspace(inlineRef.rawPath, "/repo"), {
    kind: "workspace",
    relativePath: "docs/foo%20bar.md",
  });

  const userInput = parseUserPathInput("/tmp/100%20done.md");
  assert.deepEqual(userInput, {
    rawPath: "/tmp/100%20done.md",
    isExplicitDir: false,
  });
  assert.deepEqual(resolveFileRefForWorkspace(userInput.rawPath, "/repo"), {
    kind: "external",
    localPath: "/tmp/100%20done.md",
  });
});

test("image extension SSOT helpers and BARE_FILE_EXTENSIONS include bmp and avif", () => {
  assert.deepEqual(parseInlineCodeFileRef("banner.bmp"), {
    rawPath: "banner.bmp",
  });
  assert.deepEqual(parseInlineCodeFileRef("hero.avif"), {
    rawPath: "hero.avif",
  });
  assert.deepEqual(parseInlineCodeFileRef("icon.svg"), {
    rawPath: "icon.svg",
  });

  for (const ext of ["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif"]) {
    assert.ok(RASTER_IMAGE_FILE_EXTENSIONS.has(ext));
    assert.ok(IMAGE_FILE_EXTENSIONS.has(ext));
    assert.equal(isImageFilePath(`assets/file.${ext.toUpperCase()}`), true);
    assert.equal(isRasterImageFilePath(`assets/file.${ext}`), true);
    assert.equal(isSvgFilePath(`assets/file.${ext}`), false);
  }

  assert.equal(IMAGE_FILE_EXTENSIONS.has("svg"), true);
  assert.equal(RASTER_IMAGE_FILE_EXTENSIONS.has("svg"), false);
  assert.equal(isImageFilePath("diagrams/arch.svg"), true);
  assert.equal(isSvgFilePath("diagrams/arch.SVG"), true);
  assert.equal(isRasterImageFilePath("diagrams/arch.svg"), false);

  assert.equal(isImageFilePath("README.md"), false);
  assert.equal(isImageFilePath(".png"), false);
  assert.equal(isImageFilePath("dir.png/file.txt"), false);
  assert.equal(getFileExtension("C:\\images\\photo.avif?v=1#top"), "avif");
});

test("sanitizeSvgForImage preserves benign SVG and strips active/exfiltration vectors", () => {
  // 1. Preserves benign SVG shapes, gradients, fragment refs, safe inline/stylesheet CSS, and text nodes
  const benign = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80">',
    "  <defs>",
    '    <linearGradient id="g1"><stop offset="0%" stop-color="#3b82f6"/><stop offset="100%" stop-color="#1d4ed8"/></linearGradient>',
    "  </defs>",
    "  <style>.label { fill: #111; font-size: 12px; }</style>",
    '  <rect width="120" height="80" fill="url(#g1)" style="opacity: 0.9" />',
    '  <use href="#g1" />',
    '  <text class="label">Status: ok (onclick=ignored https://example.com)</text>',
    "</svg>",
  ].join("\n");

  const sanitizedBenign = sanitizeSvgForImage(benign);
  assert.ok(sanitizedBenign);
  assert.match(sanitizedBenign, /<linearGradient id="g1">/);
  assert.match(sanitizedBenign, /fill="url\(#g1\)"/);
  assert.match(sanitizedBenign, /href="#g1"/);
  assert.match(sanitizedBenign, /style="opacity: 0\.9"/);
  assert.match(sanitizedBenign, /\.label \{fill: #111;font-size: 12px\}/);
  // Text node content is NOT mangled
  assert.ok(
    sanitizedBenign.includes(
      "Status: ok (onclick=ignored https://example.com)",
    ),
  );

  // Auto-injects xmlns when omitted on root <svg>
  const minimal = sanitizeSvgForImage('<svg viewBox="0 0 10 10"><circle r="4"/></svg>');
  assert.ok(minimal);
  assert.match(minimal, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 10 10">/);

  // 2. Strips scripts, nested smuggling, namespace-prefixed scripts, foreignObject, iframe/object/embed/applet, animate/set, event handlers, dangerous/external URLs, DOCTYPE/ENTITY, xml-stylesheet
  const hostile = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<?xml-stylesheet type="text/css" href="https://evil.example/a.css"?>',
    '<!DOCTYPE svg [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]>',
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" onload="alert(1)" onerror=alert(2)>',
    "  <script>alert('xss')</script>",
    "  <scr<script></script>ipt>alert('smuggled')</script>",
    "  <svg:script>alert('ns')</svg:script>",
    "  <foreignObject><div><img src='https://evil.example/p.png' onerror='alert(3)'/></div></foreignObject>",
    '  <iframe src="https://evil.example"></iframe>',
    '  <object data="https://evil.example/a.swf"></object>',
    '  <embed src="https://evil.example/b.swf" />',
    '  <applet code="Evil.class"></applet>',
    '  <audio src="https://evil.example/a.mp3"></audio>',
    '  <video src="https://evil.example/a.mp4"></video>',
    '  <set attributeName="href" to="javascript:alert(4)" />',
    '  <animate attributeName="x" from="0" to="10" onbegin="alert(5)" />',
    "  <style>",
    '    @import url("https://evil.example/s.css");',
    '    <![CDATA[@import "https://evil.example/cdata.css";]]>',
    "    .bad { background: u/**/rl(https://evil.example/bg.png); color: red; filter: \\75rl(https://evil.example/f); }",
    "  </style>",
    '  <a xlink:href="javascript:alert(6)" href="https://evil.example/phish" onclick="alert(7)"><rect width="10" height="10"/></a>',
    '  <use href="//evil.example/sprite.svg#x" />',
    '  <image href="data:text/html,<script>alert(8)</script>" />',
    '  <image xlink:href="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" />',
    '  <image href="data:image/png;base64,iVBORw0KGgo=" />',
    '  <path d="M0 0 L10 10" filter="url(https://evil.example/f.svg#x)" style="background: &#x75;rl(https://evil.example/e.png); stroke: #222" />',
    '  <rect/onmouseover=alert(9) width="5" height="5" />',
    "</svg>",
  ].join("\n");

  const cleaned = sanitizeSvgForImage(hostile);
  assert.ok(cleaned);
  assert.equal(/<!doctype|<!entity/i.test(cleaned), false);
  assert.equal(/xml-stylesheet/i.test(cleaned), false);
  assert.equal(/<script\b|<svg:script\b|alert\(/i.test(cleaned), false);
  assert.equal(/<foreignObject\b|<iframe\b|<object\b|<embed\b|<applet\b/i.test(cleaned), false);
  assert.equal(/<audio\b|<video\b|<animate\b|<set\b/i.test(cleaned), false);
  assert.equal(/\bon[a-z]+\s*=/i.test(cleaned), false);
  assert.equal(/javascript:|vbscript:|data:text\/html|data:image\/svg\+xml/i.test(cleaned), false);
  assert.equal(/evil\.example/i.test(cleaned), false);
  assert.equal(/@import/i.test(cleaned), false);
  // Benign declarations & safe inline raster data URL survive
  assert.match(cleaned, /color: red/);
  assert.match(cleaned, /stroke: #222/);
  assert.match(cleaned, /href="data:image\/png;base64,iVBORw0KGgo="/);

  // 3. Rejects invalid / non-SVG inputs
  for (const invalid of [
    "",
    "   ",
    "<div>not svg</div>",
    "plain text",
    "<svg>\0</svg>",
    "<!DOCTYPE html><html></html>",
  ]) {
    assert.equal(sanitizeSvgForImage(invalid), null);
  }
});

test("buildSafeImageDataUrlFromMedia enforces strict MIME allowlist and safe SVG/raster encoding", () => {
  // Raster allowlist
  const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
  assert.equal(
    buildSafeImageDataUrlFromMedia("image/png", pngB64),
    `data:image/png;base64,${pngB64}`,
  );
  assert.equal(
    buildSafeImageDataUrlFromMedia("IMAGE/AVIF", pngB64),
    `data:image/avif;base64,${pngB64}`,
  );

  // Rejects invalid base64 or disallowed MIME types
  assert.equal(buildSafeImageDataUrlFromMedia("text/html", pngB64), null);
  assert.equal(buildSafeImageDataUrlFromMedia("application/javascript", pngB64), null);
  assert.equal(buildSafeImageDataUrlFromMedia("image/tiff", pngB64), null);
  assert.equal(buildSafeImageDataUrlFromMedia("image/png", "not!valid!b64"), null);
  assert.equal(buildSafeImageDataUrlFromMedia("image/png", ""), null);

  // SVG sanitizes AND UTF-8 base64 encodes cleanly (including CJK characters)
  const svgUrl = buildSafeImageDataUrlFromMedia(
    "image/svg+xml",
    '<svg viewBox="0 0 100 40" onload="alert(1)"><script>x()</script><text>你好 Metis</text></svg>',
  );
  assert.ok(svgUrl?.startsWith("data:image/svg+xml;base64,"));
  const decodedSvg = Buffer.from(
    svgUrl.slice("data:image/svg+xml;base64,".length),
    "base64",
  ).toString("utf8");
  assert.ok(decodedSvg.includes("你好 Metis"));
  assert.ok(decodedSvg.includes('xmlns="http://www.w3.org/2000/svg"'));
  assert.equal(/onload|<script/i.test(decodedSvg), false);

  // Non-SVG text with image/svg+xml returns null
  assert.equal(buildSafeImageDataUrlFromMedia("image/svg+xml", "<html></html>"), null);
});

test("sanitizeSvgForImage closes entity <style> breakout, CSS quote brace bypass, deep tag nesting, and unquoted attr breakout", () => {
  // 1. Entity-decoded `<style>` breakout (`&lt;/style&gt;&lt;script&gt;alert(1)&lt;/script&gt;`)
  const entityBreakout = sanitizeSvgForImage(
    '<svg xmlns="http://www.w3.org/2000/svg"><style>&lt;/style&gt;&lt;script&gt;alert(1)&lt;/script&gt;</style><rect width="10" height="10"/></svg>',
  );
  assert.ok(entityBreakout !== null);
  assert.equal(/<script\b/i.test(entityBreakout), false);
  assert.equal(/alert\(/i.test(entityBreakout), false);
  assert.equal((entityBreakout.match(/<\/style>/gi) ?? []).length, 1);

  // 2. CSS quoted `}` breakout (`rect { content: "}"; background: url(https://evil.test/leak.png); }`)
  const quotedBrace = sanitizeSvgForImage(
    '<svg xmlns="http://www.w3.org/2000/svg"><style>rect { content: "}"; background: url(https://evil.test/leak.png); }</style><rect width="10" height="10"/></svg>',
  );
  assert.ok(quotedBrace !== null);
  assert.equal(/evil\.test/i.test(quotedBrace), false);
  assert.equal(/url\s*\(/i.test(quotedBrace), false);

  // Unbalanced quote in <style> still cannot leak external url()
  const unbalancedQuoteCss = sanitizeSvgForImage(
    '<svg xmlns="http://www.w3.org/2000/svg"><style>rect { content: "}; background: url(https://evil.test/leak2.png); }</style><rect width="10" height="10"/></svg>',
  );
  assert.ok(unbalancedQuoteCss !== null);
  assert.equal(/evil\.test/i.test(unbalancedQuoteCss), false);
  assert.equal(/url\s*\(/i.test(unbalancedQuoteCss), false);

  // 3. 12-layer nested `<script>` (both paired and unpaired) fails closed with null
  let nestedPaired = "<script>alert(1)</script>";
  for (let i = 0; i < 11; i += 1) {
    nestedPaired = `<scr${nestedPaired}ipt>alert(1)</script>`;
  }
  assert.equal(
    sanitizeSvgForImage(`<svg xmlns="http://www.w3.org/2000/svg">${nestedPaired}</svg>`),
    null,
  );

  let nestedUnpaired = "<script>";
  for (let i = 0; i < 11; i += 1) {
    nestedUnpaired = `<scr${nestedUnpaired}ipt>`;
  }
  assert.equal(
    sanitizeSvgForImage(`<svg xmlns="http://www.w3.org/2000/svg">${nestedUnpaired}</svg>`),
    null,
  );

  // 4. Unquoted attribute quote breakout (`<rect x=a"onload="alert(1)"y="b />`)
  const unquotedBreakout = sanitizeSvgForImage(
    '<svg xmlns="http://www.w3.org/2000/svg"><rect x=a"onload="alert(1)"y="b /></svg>',
  );
  if (unquotedBreakout !== null) {
    assert.equal(/\bon[a-z]+\s*=/i.test(unquotedBreakout), false);
    assert.equal(/alert\(/i.test(unquotedBreakout), false);
  }
  // Odd-quote unquoted attribute breakout fails closed
  const oddQuoteBreakout = sanitizeSvgForImage(
    '<svg xmlns="http://www.w3.org/2000/svg"><rect x=a"onload="alert(1)" /></svg>',
  );
  assert.equal(oddQuoteBreakout, null);

  // 5. Benign SVG styles, child combinators, gradients, and safe unquoted numeric attrs still work
  const benignRich = sanitizeSvgForImage(
    '<svg viewBox="0 0 20 20"><defs><linearGradient id="g1"><stop offset="0%" stop-color="#0af"/></linearGradient></defs><style>g &gt; rect { fill: url(#g1); stroke: #222; }</style><g><rect x=2 y=4 width="10" height="10" /></g></svg>',
  );
  assert.ok(benignRich);
  assert.match(benignRich, /fill: url\(#g1\)/);
  assert.match(benignRich, /stroke: #222/);
  assert.match(benignRich, /x="2" y="4"/);
});
