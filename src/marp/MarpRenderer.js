import { Marp } from "@marp-team/marp-core";
import container from "markdown-it-container";
import { mapToken } from "../markdown/markdownUrlMapping";

/** Slides print one per page, at their own size. */
const printCss = (html) => {
  const [, width, height] = html.match(/viewBox="0 0 (\d+) (\d+)"/) ?? [null, 1280, 720];
  return `@page { size: ${width}px ${height}px; margin: 0; }
@media print {
  html, body { height: auto; overflow: visible; }
  body { margin: 0; padding: 0; background: none; print-color-adjust: exact; -webkit-print-color-adjust: exact; }
  div.marpit > svg { display: block !important; width: ${width}px !important; height: ${height}px !important; margin: 0 !important; box-shadow: none !important; break-after: page; }
}`;
};

const previewCss = `body { background: #e8e8e8; padding: 16px; }
div.marpit > svg { display: block; width: 100%; height: auto; margin-bottom: 16px; box-shadow: 0 1px 4px rgb(0 0 0 / .2); }`;

/** Shows one slide at a time, scaled to the window; arrow keys and Page Up/Down move between them. */
const viewer = `<script>
const slides = [...document.querySelectorAll("div.marpit > svg")];
let current = 0;
const show = (n) => slides.forEach((s, i) => s.classList.toggle("active", i === (current = Math.max(0, Math.min(slides.length - 1, n)))));
addEventListener("keydown", (e) => {
  if (e.key === "ArrowRight" || e.key === "PageDown") show(current + 1);
  if (e.key === "ArrowLeft" || e.key === "PageUp") show(current - 1);
});
show(0);
</script>`;

/** A file as a `data:` URL, or as text; one the browser can't fetch, e.g. from another origin without CORS, stays a link. */
const fetchFile = async (url, asText) => {
  try {
    const response = await fetch(url);
    if (!response.ok) throw `HTTP ${response.status}`;
    if (asText) return await response.text();
    const blob = await response.blob();
    return await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.readAsDataURL(blob);
    });
  } catch (e) {
    console.warn(`Not inlined, ${url} stays a link: ${e}`);
    return asText ? null : url;
  }
};

/**
 * Whether a URL is on the page's origin, whose files are fetched with the page's session. So only the URLs `mapUrl` gave
 * are inlined from there, which the embedding keeps to the deck's own files: not e.g. one in the deck's raw HTML or CSS,
 * which could be anything the viewer can see, with the deck's scripts reading it.
 */
const sameOrigin = (url) => new URL(url, location.href).origin === location.origin;

/**
 * Puts into a rendered deck the files whose URLs `wanted` picks: images of its slides, files of its styles (e.g. fonts),
 * and its scripts, which it returns as HTML, inlined or still loaded from their URLs.
 */
const inline = async ({ html, css, scripts }, wanted, file) => {
  const urls = [
    // Images, not e.g. iframes, which show other pages
    ...html.flatMap((slide) => [...slide.matchAll(/<img [^>]*?src="([^"]+)"|url\(&quot;(.+?)&quot;\)/g)].map((m) => m[1] ?? m[2])),
    // The theme's and the deck's own styles, e.g. fonts
    ...[...css.matchAll(/url\((["']?)(.+?)\1\)/g)].map((m) => m[2]),
  ].filter((url, i, all) => !url.startsWith("data:") && all.indexOf(url) === i && wanted(url.replaceAll("&amp;", "&")));
  const data = await Promise.all(urls.map((url) => file(url.replaceAll("&amp;", "&"))));
  urls.forEach((url, i) => {
    html = html.map((slide) => slide.replaceAll(url, data[i]));
    css = css.replaceAll(url, data[i]);
  });
  const code = await Promise.all(scripts.map((src) => wanted(src) && file(src, true)));
  return {
    html,
    css,
    scripts: scripts.map((src, i) =>
      code[i] ? `<script>${code[i].replaceAll("</script", "<\\/script")}</script>` : `<script src="${src}"></script>`,
    ),
  };
};

/**
 * A renderer for MyST Editor's `renderer` option, showing the document as [Marp](https://marp.app/) slides.
 * Besides Marp's own directives, the front matter of a deck can set:
 * - `scripts`: URLs of classic (not module) scripts for the slides, e.g. defining custom elements used as widgets.
 *   Since the PDF is printed, widgets need `@media print` styles for what they should show there.
 * - `prefixes`: short names for long URL prefixes, e.g. with `myst: https://raw.githubusercontent.com/antmicro/myst-editor/main/`, `![](myst:assets/MyST-Editor--GH-readme.png)` is an image from there.
 * The URLs of images, links and scripts then go through the editor's `mapUrl`.
 * @param {object} opts
 * @param {string} [opts.theme] CSS of a Marp theme (starting with a `@theme name` comment), used unless a deck picks another one.
 *   Its fonts have to be on the page's origin, inlined as `data:` URLs, or allow CORS: the preview frame has an opaque origin.
 * The preview fetches files on the page's origin itself, with its session, which the frame doesn't have, and puts them in.
 */
export function createMarpRenderer({ theme } = {}) {
  const marp = new Marp({ html: true });
  if (theme) marp.themeSet.default = marp.themeSet.add(theme);

  // Classes and identifiers as in Jupyter Book 2, inline options of a div around blocks and a span around text:
  // `:::{div .callout}` and {span .highlight}`text`, both with Markdown inside
  const options = String.raw`((?:\s+(?:\.[\w-]+|#(?![0-9])[\w-]+))*)\s*\}`;
  const attrs = (opts) => {
    const classes = opts.match(/(?<=\.)[\w-]+/g)?.join(" ");
    const [, id] = opts.match(/.*#([\w-]+)/) ?? [];
    return [classes && ["class", classes], id && ["id", id]].filter(Boolean);
  };
  const div = new RegExp(String.raw`^\{div${options}$`);
  marp.use(container, "div", {
    validate: (params) => div.test(params.trim()),
    render: (tokens, i, opts, env, slf) => {
      if (tokens[i].nesting === 1) tokens[i].attrs = attrs(tokens[i].info.trim().match(div)[1]);
      return slf.renderToken(tokens, i, opts);
    },
  });
  const span = new RegExp(String.raw`^\{span${options}(\`+)`);
  marp.markdown.inline.ruler.before("backticks", "span", (state, silent) => {
    const [opening, opts, ticks] = state.src.slice(state.pos, state.posMax).match(span) ?? [];
    if (!opening) return false;
    const start = state.pos + opening.length;
    // The body ends at the next run of as many backticks, as an inline code span does
    const closing = new RegExp(`(?<!\`)${ticks}(?!\`)`, "g");
    closing.lastIndex = start;
    const end = closing.exec(state.src)?.index;
    if (end === undefined || end >= state.posMax) return false;
    if (!silent) {
      state.push("span_open", "span", 1).attrs = attrs(opts);
      state.md.inline.parse(state.src.slice(start, end), state.md, state.env, state.tokens);
      state.push("span_close", "span", -1);
    }
    state.pos = end + ticks.length;
    return true;
  });

  // What the deck being rendered sets, filled in by Marp as it parses the front matter
  let deck;
  marp.customDirectives.global.scripts = (value) => ((deck.scripts = [value].flat().filter(Boolean)), {});
  marp.customDirectives.global.prefixes = (value) => ((deck.prefixes = value), {});
  const resolve = (tag, url) => {
    const [, name, rest] = url.match(/^([\w-]+):(.*)$/s) ?? [];
    const mapped = deck.mapUrl(tag, Object.hasOwn(deck.prefixes, name ?? "") ? deck.prefixes[name] + rest : url);
    if (mapped != null) deck.mapped.add(mapped);
    return mapped;
  };
  // Marp parses images before the front matter, so their URLs are mapped after it, also where Marp keeps them for backgrounds
  marp.markdown.core.ruler.after("marpit_directives_global_parse", "map_urls", ({ tokens }) => {
    for (const token of tokens.flatMap((t) => [t, ...(t.children ?? [])])) {
      mapToken(token, resolve);
      if (token.meta?.marpitImage) token.meta.marpitImage.url = token.attrGet("src") ?? "";
    }
  });
  const renderDeck = (text, mapUrl, opts) => {
    deck = { scripts: [], prefixes: {}, mapUrl, mapped: new Set() };
    const rendered = marp.render(text, opts);
    return { ...rendered, scripts: deck.scripts.map((src) => resolve("script", src)).filter(Boolean), mapped: deck.mapped };
  };

  // Each file is fetched once: attachments changed meanwhile show after reloading the page
  const files = new Map();
  const file = (url, asText) => {
    const key = (asText ? "text:" : "data:") + url;
    if (!files.has(key)) files.set(key, fetchFile(url, asText));
    return files.get(key);
  };

  return {
    async render(text, mapUrl) {
      // Files on the page's origin may need its session, which the frame doesn't have, so the page fetches them
      const deck = renderDeck(text, mapUrl, { htmlAsArray: true });
      const { html, css, scripts } = await inline(deck, (url) => deck.mapped.has(url) && sameOrigin(url), file);
      return {
        css: css + previewCss + printCss(html[0] ?? ""),
        chunks: html.map((slide) => `<div class="marpit">${slide}</div>`),
        head: scripts.join(""),
      };
    },

    /** One self-contained file: images, fonts and scripts are inlined. */
    async exportHtml(text, mapUrl, title = "") {
      const deck = renderDeck(text, mapUrl, { htmlAsArray: true });
      const { html, css, scripts } = await inline(deck, (url) => deck.mapped.has(url) || !sameOrigin(url), file);
      const slides = html.map((slide) => `<div class="marpit">${slide}</div>`).join("");
      return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${marp.markdown.utils.escapeHtml(title)}</title>
<style>${css}
html, body { margin: 0; height: 100%; background: #000; overflow: hidden; }
div.marpit > svg { display: none; width: 100vw; height: 100vh; }
div.marpit > svg.active { display: block; }
${printCss(slides)}</style>
${scripts.join("")}
</head><body>${slides}${viewer}</body></html>`;
    },
  };
}
