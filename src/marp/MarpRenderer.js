import { Marp } from "@marp-team/marp-core";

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

/** A file the browser can't fetch, e.g. from another origin without CORS, stays a link. */
const dataUrl = async (url) => {
  try {
    const blob = await (await fetch(url)).blob();
    return await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.readAsDataURL(blob);
    });
  } catch (e) {
    console.warn(`Not inlined, ${url} stays a link: ${e}`);
    return url;
  }
};

/**
 * A renderer for MyST Editor's `renderer` option, showing the document as [Marp](https://marp.app/) slides.
 * @param {object} opts
 * @param {string} [opts.theme] CSS of a Marp theme (starting with a `@theme name` comment), used unless a deck picks another one.
 *   Its fonts have to be inlined as `data:` URLs: the preview frame has an opaque origin, from which other fonts need CORS.
 * @param {string[]} [opts.scripts] URLs of classic (not module) scripts for the slides, e.g. defining custom elements used as widgets.
 *   Since the PDF is printed, widgets need `@media print` styles for what they should show there.
 */
export function createMarpRenderer({ theme, scripts = [] } = {}) {
  const marp = new Marp({ html: true });
  if (theme) marp.themeSet.default = marp.themeSet.add(theme);

  return {
    render(text) {
      const { html, css } = marp.render(text, { htmlAsArray: true });
      return { css: css + previewCss + printCss(html[0] ?? ""), chunks: html.map((slide) => `<div class="marpit">${slide}</div>`) };
    },

    head: scripts.map((src) => `<script src="${src}"></script>`).join(""),

    /** One self-contained file: images, fonts and scripts are inlined. */
    async exportHtml(text) {
      let { html, css } = marp.render(text);
      const urls = new Set([
        // Images, not e.g. iframes, which show other pages
        ...[...html.matchAll(/<img [^>]*?src="([^"]+)"|url\(&quot;(.+?)&quot;\)/g)].map((m) => m[1] ?? m[2]),
        // The theme's and the deck's own styles, e.g. fonts
        ...[...css.matchAll(/url\((["']?)(.+?)\1\)/g)].map((m) => m[2]),
      ]);
      for (const url of [...urls].filter((u) => !u.startsWith("data:"))) {
        const data = await dataUrl(url.replaceAll("&amp;", "&"));
        html = html.replaceAll(url, data);
        css = css.replaceAll(url, data);
      }
      const inlined = await Promise.all(scripts.map(async (src) => (await (await fetch(src)).text()).replaceAll("</script", "<\\/script")));
      return `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>${css}
html, body { margin: 0; height: 100%; background: #000; overflow: hidden; }
div.marpit > svg { display: none; width: 100vw; height: 100vh; }
div.marpit > svg.active { display: block; }
${printCss(html)}</style>
${inlined.map((code) => `<script>${code}</script>`).join("")}
</head><body>${html}${viewer}</body></html>`;
    },
  };
}
