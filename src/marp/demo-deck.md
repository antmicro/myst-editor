---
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

- `---` on a line of its own starts a new slide
- The front matter sets the whole deck, e.g. `paginate: true` for page numbers, and `scripts` for widgets
- `<!-- _class: lead -->` styles a single slide, with a class from the theme
- Everything else is plain [Marp](https://marp.app/) Markdown

---

![bg right:40%](example-image.svg)

## Images

`![bg right:40%](image.svg)` puts an image on the right 40% of the slide.

Without `bg`, an image flows with the text like in any document.

---

<style>
.from-style-tag { color: #dc2626; }
</style>

## Deck styles

A deck can add CSS on top of the theme, for all of its slides:

- <span class="from-front-matter">Green, from `style:` in the front matter</span>
- <span class="from-style-tag">Red, from a `<style>` tag, which applies to every slide wherever it is</span>

```yaml
style: |
  .from-front-matter { color: #16a34a; }
```

```html
<style>
  .from-style-tag {
    color: #dc2626;
  }
</style>
```

---

<style scoped>
h2 { color: #2563eb; }
p { font-style: italic; }
</style>

## Slide styles

`<style scoped>` styles only its own slide, like this one's blue heading and italic paragraphs:

```html
<style scoped>
  h2 {
    color: #2563eb;
  }
  p {
    font-style: italic;
  }
</style>
```

---

## Widgets

Custom elements defined by the deck's `scripts` work on slides, e.g. compound growth:

<growth-chart></growth-chart>

Drag the slider. In the PDF, widgets show what their print styles say.

---

## Sharing

- **Print to PDF** prints the slides, one per page (use Chrome)
- **Download as HTML** saves one self-contained file to present with the arrow keys
