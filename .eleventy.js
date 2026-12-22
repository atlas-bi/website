const fs = require('node:fs');
const path = require('node:path');
// @11ty/eleventy-img v7 is ESM-only; CJS require returns the module namespace.
const eleventyImg = require('@11ty/eleventy-img');
const Image =
  typeof eleventyImg === 'function' ? eleventyImg : eleventyImg.default;
const syntaxHighlight = require('@11ty/eleventy-plugin-syntaxhighlight');
const slugify = require('slugify');
const metagen = require('eleventy-plugin-metagen');
const eleventyNavigationPlugin = require('@11ty/eleventy-navigation');
const schema = require('@quasibit/eleventy-plugin-schema');
const editOnGithub = require('eleventy-plugin-edit-on-github');
const rollupPlugin = require('eleventy-plugin-rollup');
const { nodeResolve } = require('@rollup/plugin-node-resolve');
const commonjs = require('@rollup/plugin-commonjs');
const cleanup = require('rollup-plugin-cleanup');

const slugifyCustom = (s) =>
  slugify(s, { lower: true, remove: /[*+~.()'"!:@]/g });

const unwrapper = (html) => {
  return html.replace(/^<p[^>]*>/, '').replace(/<\/p>$/, '');
};

// Coolify/Docker builds hang when many {% image %} shortcodes run at once.
// Default eleventy-img concurrency is 8–16 (CPU-based); cap it in CI and allow override.
const isCiImgBuild =
  process.env.ELEVENTY_IMG_CI === '1' ||
  process.env.CI === 'true' ||
  process.env.COOLIFY === 'true';

const imgConcurrency = Number(
  process.env.ELEVENTY_IMG_CONCURRENCY || (isCiImgBuild ? 1 : 2),
);
Image.concurrency =
  Number.isFinite(imgConcurrency) && imgConcurrency > 0 ? imgConcurrency : 1;

const imgTimeoutMs = Number(process.env.ELEVENTY_IMG_TIMEOUT_MS || 90000);
const fetchTimeoutMs = Number(process.env.ELEVENTY_FETCH_TIMEOUT_MS || 20000);
const skipRemoteImages =
  process.env.ELEVENTY_SKIP_REMOTE_IMAGES === '1' || isCiImgBuild;
const skipRemoteContent =
  process.env.ELEVENTY_SKIP_REMOTE === '1' ||
  process.env.SKIP_REMOTE_CONTENT === '1';

function withTimeout(promise, ms, label) {
  if (!Number.isFinite(ms) || ms <= 0) return promise;
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`${label} timed out after ${ms}ms`));
      }, ms);
    }),
  ]);
}

async function imageShortcode(
  src,
  alt,
  sizes,
  type = 'asdf',
  loading = 'lazy',
  decoding = 'async',
  classes = '',
  fetchpriority = '',
) {
  const isRemote = /^https?:\/\//i.test(String(src));
  if (isRemote && skipRemoteImages) {
    const cls = classes || 'm-0';
    const priorityAttr = fetchpriority
      ? ` fetchpriority="${fetchpriority}"`
      : '';
    return `<img src="${src}" alt="${alt}" sizes="${sizes}" loading="${loading}" decoding="${decoding}" class="${cls}"${priorityAttr}>`;
  }

  // Fewer widths + milder PNG compression in CI to keep Coolify builds under memory/CPU limits.
  const widths = isCiImgBuild ? [300, 600, 1200] : [96, 400, 800, 1200];

  const metadata = await withTimeout(
    Image(src, {
      widths,
      formats: ['webp', 'png'],
      sharpWebpOptions: {
        quality: 65,
      },
      sharpPngOptions: {
        compressionLevel: isCiImgBuild ? 6 : 9,
        quality: 70,
      },
      outputDir: './_site/static/img/',
      urlPath: '/static/img/',
      useCache: true,
      cacheOptions: {
        duration: '1y',
        directory: '.cache/eleventy-img',
      },
      failOnError: true,
    }),
    imgTimeoutMs,
    `eleventy-img (${src})`,
  );

  const imageAttributes = {
    alt,
    sizes,
    loading: loading,
    decoding: decoding,
    class: classes || 'm-0',
  };
  if (fetchpriority) {
    imageAttributes.fetchpriority = fetchpriority;
  }

  if (type === 'boxed') {
    return (
      `<div class="mt-8"><div class="inline-block">` +
      Image.generateHTML(metadata, imageAttributes) +
      `</div></div>`
    );
  }
  // Prefer a mid-size fallback so the <img src> is not a 1200px asset.
  const fallback =
    metadata.webp?.[Math.min(2, metadata.webp.length - 1)] ||
    metadata.png[Math.min(2, metadata.png.length - 1)];
  const highsrc = metadata.png[metadata.png.length - 1];
  const priorityAttr = fetchpriority
    ? `\n        fetchpriority="${fetchpriority}"`
    : '';
  return `<picture>
    ${Object.values(metadata)
      .map((imageFormat) => {
        return `  <source type="${imageFormat[0].sourceType}" srcset="${imageFormat.map((entry) => entry.srcset).join(', ')}" sizes="${sizes}">`;
      })
      .join('\n')}
      <img
        src="${fallback.url}"
        width="${highsrc.width}"
        height="${highsrc.height}"
        alt="${alt}"
        loading="${loading}"
        decoding="${decoding}"${priorityAttr}
        class="${classes}">
    </picture>`;
}

// from https://github.com/pusher/docs/blob/main/.eleventy.js
// widont is a function that takes a string and replaces the space between the last two words with a non breaking space. This stops typographic widows forming
const widont = (string) => {
  return string.split(' ').length > 2
    ? string.replace(/\s([^\s<]+)\s*$/, '\u00A0$1')
    : string;
};

async function getPage(url) {
  if (skipRemoteContent) {
    return `<!-- skipped remote content (${url}) -->`;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), fetchTimeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const body = await response.text();
    let fixed = body.replace(/```env/g, '```ini');
    fixed = fixed.replace(/```sh/g, '```bash');
    return fixed;
  } catch (err) {
    console.warn(`[get_page] ${url}: ${err.message || err}`);
    return `<!-- failed to fetch remote content (${url}) -->`;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = async (eleventyConfig) => {
  const { EleventyRenderPlugin } = await import('@11ty/eleventy');
  const RenderManager = EleventyRenderPlugin.RenderManager;

  eleventyConfig.setUseGitIgnore(false);
  eleventyConfig.addFilter('widont', widont);
  eleventyConfig.addWatchTarget('./src/static/');
  eleventyConfig.addExtension('sh', {
    key: 'njk',
  });
  eleventyConfig.addNunjucksAsyncShortcode('image', imageShortcode);
  eleventyConfig.addNunjucksAsyncShortcode('get_page', getPage);

  eleventyConfig.addPlugin(syntaxHighlight, {
    preAttributes: {
      class: ({ language }) =>
        `group/code animate-fade rounded-lg bg-slate-900/80 language-${language || 'plain'}`,
    },
  });
  eleventyConfig.addPlugin(metagen);
  eleventyConfig.setServerPassthroughCopyBehavior('passthrough');

  // Same-origin proxies → private intranet services (Meilisearch + GlitchTip + Umami).
  const { createGlitchtipMiddleware } = require('./scripts/glitchtip-proxy');
  const { createMeiliSearchMiddleware } = require('./scripts/meili-proxy');
  const { createAnalyticsMiddleware } = require('./scripts/analytics-proxy');
  const { createWwwRedirectMiddleware } = require('./scripts/www-redirect');
  const {
    createSecurityHeadersMiddleware,
  } = require('./scripts/security-headers');
  eleventyConfig.setServerOptions({
    port: Number(process.env.PORT || 8080),
    middleware: [
      createSecurityHeadersMiddleware(),
      createWwwRedirectMiddleware(),
      createMeiliSearchMiddleware(),
      createGlitchtipMiddleware(),
      createAnalyticsMiddleware(),
    ],
  });

  eleventyConfig.addPlugin(eleventyNavigationPlugin);
  eleventyConfig.addPlugin(schema);
  eleventyConfig.addPlugin(rollupPlugin, {
    rollupOptions: {
      output: { format: 'es', name: 'module', dir: '_site/static/js' },
      plugins: [
        nodeResolve({ browser: true }),
        commonjs({ sourceMap: false }),
        cleanup(),
      ],
    },
  });
  eleventyConfig.addPlugin(editOnGithub, {
    github_edit_repo: 'https://github.com/atlas-bi/website',
    github_edit_text: 'Edit this page on GitHub',
    github_edit_class: 'hover:text-slate-900 dark:hover:text-slate-400',
  });

  /* Markdown Plugins */
  const markdownItAnchor = require('markdown-it-anchor');
  const markdownIt = require('markdown-it')({
    html: true,
    breaks: true,
    linkify: true,
    typographer: true,
  });

  const opts = {
    level: [2, 3, 4, 5],
    permalink: markdownItAnchor.permalink.linkInsideHeader({
      class:
        'absolute -ml-7 flex items-center opacity-0 border-0 group-hover:opacity-100 text-blue-400 hover:text-blue-800 transition-colors no-underline',
      symbol: '∞',
      placement: 'before',
    }),
    slugify: slugifyCustom,
  };

  const mapping = {
    h1: 'text-3xl sm:text-4xl font-extrabold text-slate-900 tracking-tight dark:text-slate-200',
    h2: 'group flex -ml-4 pl-4',
    h3: 'border-b',
    a: 'text-sky-700 hover:text-sky-800 underline',
    p: 'mt-8',
    table: 'table',
  };

  markdownIt.renderer.rules.code_inline = (tokens, idx) => {
    const token = tokens[idx];
    return `<code class="bg-slate-200 py-1 -my-1 rounded">${markdownIt.utils.escapeHtml(token.content)}</code>`;
  };
  markdownIt
    .use(markdownItAnchor, opts)
    .use(require('@toycode/markdown-it-class'), mapping)
    .use(require('markdown-it-div'), 'div', {});

  markdownIt.core.ruler.push('fix-heading-skip', (state) => {
    const opens = state.tokens.filter((token) => token.type === 'heading_open');
    const has = (level) => opens.some((token) => token.tag === `h${level}`);
    if (has(1) && !has(2) && has(3)) {
      for (const token of state.tokens) {
        if (
          (token.type === 'heading_open' || token.type === 'heading_close') &&
          token.tag === 'h3'
        ) {
          token.tag = 'h2';
        }
      }
    }
  });

  eleventyConfig.setLibrary('md', markdownIt);

  // Docs pages embed GitHub READMEs, whose badge <img> tags often have no alt
  // attribute. Give those images alt text from the badge service and metric.
  const badgeAltFromSrc = (src) => {
    const s = String(src || '');
    if (/codacy\.com/i.test(s)) return 'Codacy grade';
    if (/codecov\.io/i.test(s)) return 'Codecov coverage';
    const sonar = s.match(/metric=([a-z_]+)/i);
    if (/sonarcloud\.io/i.test(s)) {
      return sonar
        ? 'SonarCloud ' + sonar[1].replace(/_/g, ' ')
        : 'SonarCloud badge';
    }
    if (/badgen\.net\/discord/i.test(s)) return 'Discord chat';
    if (/badgen\.net\/github\/release/i.test(s)) return 'Latest release';
    if (/shields\.io|badgen\.net|badge/i.test(s)) return 'Badge';
    return 'Image';
  };
  const addMissingImgAlt = (html) =>
    String(html).replace(/<img\b[^>]*>/gi, (tag) => {
      const alt = tag.match(/\salt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
      if (alt && (alt[1] ?? alt[2] ?? alt[3] ?? '').trim() !== '') return tag;
      const src = tag.match(/\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
      const text = badgeAltFromSrc(src ? (src[1] ?? src[2] ?? src[3]) : '');
      const escaped = markdownIt.utils.escapeHtml(text);
      if (alt) {
        return tag.replace(
          /\salt\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i,
          ' alt="' + escaped + '"',
        );
      }
      return tag.replace(/^<img\b/i, '<img alt="' + escaped + '"');
    });
  for (const ruleName of ['html_block', 'html_inline']) {
    const original = markdownIt.renderer.rules[ruleName];
    markdownIt.renderer.rules[ruleName] = (tokens, idx, options, env, self) =>
      addMissingImgAlt(
        original
          ? original(tokens, idx, options, env, self)
          : tokens[idx].content,
      );
  }
  const originalImage = markdownIt.renderer.rules.image;
  markdownIt.renderer.rules.image = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    if (!token.content || !token.content.trim()) {
      token.content = badgeAltFromSrc(token.attrGet('src'));
    }
    return originalImage
      ? originalImage(tokens, idx, options, env, self)
      : self.renderToken(tokens, idx, options);
  };

  // Embed search hit template in HTML (avoids a fetch that bots/WAF often 403).
  eleventyConfig.addShortcode('searchResultsTemplate', () =>
    fs.readFileSync(
      path.join(__dirname, 'src/_includes/components/searchResults.njk'),
      'utf8',
    ),
  );

  // copy installers
  // eleventyConfig.addPassthroughCopy({"src/installers": "installers"});

  eleventyConfig.addShortcode('version', () => String(Date.now()));

  // copy images
  eleventyConfig.addPassthroughCopy({
    'src/static/img': 'static/img',
  });

  // copy favicon
  eleventyConfig.addPassthroughCopy({
    'src/static/img/favicon.ico': 'favicon.ico',
  });

  eleventyConfig.addFilter('jsonify', (text) => {
    return JSON.stringify(text).replace(/(?:\\n\s*){2,}/g, '\\n');
  });

  eleventyConfig.addFilter('noSrc', (text) => {
    return text.replace(/\.?\/src/, '');
  });

  eleventyConfig.addFilter('niceDate', (value) => {
    try {
      const options = { year: 'numeric', month: 'short', day: 'numeric' };
      return value.toLocaleDateString('en-us', options);
    } catch (_e) {
      return value;
    }
  });

  eleventyConfig.addFilter('startsWith', (value, check) => {
    return value.startsWith(check);
  });

  eleventyConfig.addShortcode('year', () => {
    return new Date().getFullYear();
  });

  eleventyConfig.addFilter('flattenNavigationAndAddNextPrev', (nav) => {
    const flat = [];
    const visit = (items) => {
      for (const item of items) {
        flat.push(item);
        visit(item.children);
      }
    };
    visit(nav);
    return flat;
  });

  eleventyConfig.addFilter('algExcerpt', (text) => {
    // Strip tags; attribute values may contain ">" (e.g. Tailwind [&>svg]).
    return String(text || '')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<(?:[^>"']|"[^"]*"|'[^']*')*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .substring(0, 8000);
  });

  eleventyConfig.addAsyncFilter('render', async (value, _ctx) => {
    const renderMgr = new RenderManager();
    const t = await renderMgr.compile(value, 'njk');
    const h = (await t()).replace(/^\s*---(.*)---\s*$/gms, '');
    return h;
  });

  eleventyConfig.addCollection('search', (collection) =>
    collection.getFilteredByGlob('**/*.md'),
  );

  const icons = {
    note: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-4 w-4" aria-hidden="true"><path d="M15.5 3H5a2 2 0 0 0-2 2v14c0 1.1.9 2 2 2h14a2 2 0 0 0 2-2V8.5L15.5 3Z"></path><path d="M15 3v6h6"></path></svg>',
    hint: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-4 w-4" aria-hidden="true"><circle cx="12" cy="12" r="10"></circle><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"></path><path d="M12 17h.01"></path></svg>',
    alert:
      '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-4 w-4" aria-hidden="true"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"></path><line x1="12" x2="12" y1="9" y2="13"></line><line x1="12" x2="12.01" y1="17" y2="17"></line></svg>',
  };

  eleventyConfig.addShortcode(
    'admonition',
    (icon, title, text) =>
      `<div class="mt-8 relative w-full rounded-lg border p-4 [&>svg]:absolute [&>svg]:text-foreground [&>svg]:left-4 [&>svg]:top-4 [&>svg+div]:translate-y-[-3px] [&:has(svg)]:pl-11 bg-background text-foreground ${icon}">
    ${icons[icon]}
    <p class="mb-1 font-medium leading-none tracking-tight">${title}</p>
      <div class="text-sm [&amp;_p]:leading-relaxed mt-0">${unwrapper(markdownIt.render(text))}</div>
    </div>`,
  );

  eleventyConfig.addFilter('markdown', (value) => {
    return `${markdownIt.render(value)}`;
  });

  return {
    dir: {
      input: 'src',
      formats: 'njk',
      includes: '_includes',
      data: '_data',
      output: '_site',
    },
    templateFormats: ['md', 'html', 'njk', '11ty.js'],
    htmlTemplateEngine: 'njk',
    markdownTemplateEngine: 'njk',
    passthroughFileCopy: true,
  };
};
