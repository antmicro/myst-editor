import "./assets/MystEditor-ab9f9f05.js";
import t from "./MystEditor.js";
import { createMarpRenderer as s } from "./MarpRenderer.js";
const i = `/* @theme example */
/* An example Marp theme: a plain light look, to be replaced by one of your own (see https://marpit.marp.app/theme-css). */

section {
  width: 1280px;
  height: 720px;
  padding: 64px 80px;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  justify-content: flex-start;
  background: #fff;
  color: #3a3a3a;
  font:
    28px/1.5 system-ui,
    sans-serif;
}

h1,
h2 {
  margin: 0 0 32px;
  color: #111;
  font-weight: 600;
  letter-spacing: -0.02em;
}
h1 {
  font-size: 64px;
}
h2 {
  font-size: 44px;
}

code {
  padding: 2px 6px;
  border-radius: 4px;
  background: #f0f0f0;
  font-size: 0.85em;
}
pre {
  margin: 0 0 24px;
}
pre code {
  display: block;
  padding: 16px 24px;
  font-size: 22px;
  line-height: 1.4;
}

a {
  color: #2563eb;
}

/* \`<!-- _class: lead -->\`: a title slide */
section.lead {
  justify-content: center;
}
section.lead h1 {
  font-size: 80px;
}

/* Page numbers, with \`paginate: true\` */
section::after {
  font-size: 18px;
  color: #999;
}
`, a = `---
paginate: true
scripts:
  - example-widget.js
style: |
  .from-front-matter { color: #16a34a; }
---

<!-- _class: lead -->
<!-- _paginate: false -->

# Slide decks in MyST Editor

Write Markdown, get slides: a PDF to attach to an email, or an HTML file to present.

---

## Slides are Markdown

- \`---\` on a line of its own starts a new slide
- The front matter sets the whole deck, e.g. \`paginate: true\` for page numbers, and \`scripts\` for widgets
- \`<!-- _class: lead -->\` styles a single slide, with a class from the theme
- Everything else is plain [Marp](https://marp.app/) Markdown

---

![bg right:40%](example-image.svg)

## Images

\`![bg right:40%](image.svg)\` puts an image on the right 40% of the slide.

Without \`bg\`, an image flows with the text like in any document.

---

<style>
.from-style-tag { color: #dc2626; }
</style>

## Deck styles

A deck can add CSS on top of the theme, for all of its slides:

- <span class="from-front-matter">This is styled green by \`style:\` in the front matter</span>
- <span class="from-style-tag">This is styled red by a \`<style>\` tag, which applies to every slide wherever it is</span>

\`\`\`yaml
style: |
  .from-front-matter { color: #16a34a; }
\`\`\`

\`\`\`html
<style>
.from-style-tag { color: #dc2626; }
</style>
\`\`\`

---

<style scoped>
h2 { color: #2563eb; }
p { font-style: italic; }
</style>

## Slide styles

\`<style scoped>\` styles only its own slide, like this one's blue heading and italic paragraphs:

\`\`\`html
<style scoped>
h2 { color: #2563eb; }
p { font-style: italic; }
</style>
\`\`\`

---

<style scoped>
  .callout {
    border-left: 6px solid #2563eb;
    padding-left: 24px;
  }
  .callout img {
    vertical-align: middle;
    border: 3px solid #2563eb;
    border-radius: 8px;
  }
  .highlight {
    background: #fef08a;
  }
</style>

## Classes

:::{div .callout}
![w:48](example-image.svg) A \`div\` gives a class to the blocks inside it.
:::

And a \`span\` gives one to a {span .highlight}\`few words\`.

\`\`\`md
:::{div .callout}
![w:48](example-image.svg) A \`div\` gives a class to the blocks inside it.
:::

And a \`span\` gives one to a {span .highlight}\`few words\`.
\`\`\`

---

## Widgets

Custom elements defined by the deck's \`scripts\` work on slides, e.g. compound growth:

<growth-chart></growth-chart>

Drag the slider. In the PDF, widgets show what their print styles say.

---

## Sharing

- **Print to PDF** prints the slides, one per page (use Chrome)
- **Download as HTML** saves one self-contained file to present with the arrow keys
`, o = `// An example widget for slides: a custom element, interactive in the editor's preview and the downloaded HTML.
// The PDF can't be clicked, so \`@media print\` decides what it shows there instead: the curve at the rate set.
customElements.define(
  "growth-chart",
  class extends HTMLElement {
    connectedCallback() {
      const periods = 20;
      const root = this.attachShadow({ mode: "open" });
      root.innerHTML = \`<style>
          :host { display: block; }
          svg { display: block; width: 100%; overflow: visible; }
          path { fill: none; stroke: #2563eb; stroke-width: 4; }
          line { stroke: #ccc; }
          text { font: 16px system-ui, sans-serif; fill: #999; }
          label { display: flex; align-items: center; gap: 24px; margin-top: 16px; }
          input { flex: 1; }
          @media print { input { display: none; } }
        </style>
        <svg viewBox="0 0 1000 180">
          <line x1="0" y1="180" x2="1000" y2="180" /><line x1="0" y1="0" x2="0" y2="180" />
          <path /><text x="8" y="16"></text><text x="1000" y="170" text-anchor="end">\${periods} periods</text>
        </svg>
        <label><span></span><input type="range" min="1" max="50" value="10" /></label>\`;
      const [path, input, max, summary] = ["path", "input", "text", "span"].map((s) => root.querySelector(s));
      const update = () => {
        const rate = input.value / 100;
        const final = (1 + rate) ** periods;
        const factor = \`\xD7\${final.toFixed(final < 10 ? 1 : 0)}\`;
        const points = Array.from({ length: periods * 5 + 1 }, (_, i) => {
          const t = i / 5;
          return \`\${(t / periods) * 1000},\${180 - (((1 + rate) ** t - 1) / (final - 1)) * 180}\`;
        });
        path.setAttribute("d", \`M\${points.join("L")}\`);
        max.textContent = factor;
        summary.textContent = \`\${input.value}% per period: \${factor} after \${periods}\`;
      };
      input.oninput = update;
      update();
    }
  },
);
`, l = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400">
  <rect width="400" height="400" fill="#eef2ff"/>
  <circle cx="200" cy="170" r="90" fill="#2563eb"/>
  <rect x="90" y="290" width="220" height="24" rx="12" fill="#93c5fd"/>
  <rect x="130" y="330" width="140" height="24" rx="12" fill="#bfdbfe"/>
</svg>
`, r = {
  "example-widget.js": `data:text/javascript,${encodeURIComponent(o)}`,
  "example-image.svg": `data:image/svg+xml,${encodeURIComponent(l)}`
};
t({
  id: "demo",
  title: "Slide deck demo",
  initialText: a,
  renderer: s({
    theme: i
  }),
  mapUrl: (d, n) => {
    var e;
    return (e = r[n]) != null ? e : new URL(n, location.href).href;
  }
}, document.getElementById("myst"));
//# sourceMappingURL=marp.js.map
