// An example widget for slides: a custom element, interactive in the editor's preview and the downloaded HTML.
// The PDF can't be clicked, so `@media print` decides what it shows there instead.
customElements.define(
  "example-counter",
  class extends HTMLElement {
    connectedCallback() {
      let count = 0;
      const root = this.attachShadow({ mode: "open" });
      root.innerHTML = `<style>
          button { font: inherit; padding: 8px 24px; border-radius: 999px; border: 0; background: #111; color: #fff; cursor: pointer; }
          .print { display: none; }
          @media print { button { display: none; } .print { display: inline; } }
        </style>
        <button></button><span class="print">A button counting clicks, in the HTML version.</span>`;
      const button = root.querySelector("button");
      const update = () => (button.textContent = `Clicked ${count} times`);
      button.onclick = () => (count++, update());
      update();
    }
  },
);
