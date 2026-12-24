import "./assets/MystEditor-ab9f9f05.js";
import e from "./MystEditor.js";
import { createMarpRenderer as t } from "./MarpRenderer.js";
const s = `/* @theme example */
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
`;
e({
  id: "demo",
  title: "Slide deck demo",
  initialText: a,
  renderer: t({
    theme: s
  }),
  mapUrl: (i, n) => new URL(n, location.href).href
}, document.getElementById("myst"));
//# sourceMappingURL=marp.js.map
