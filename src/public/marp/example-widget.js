// An example widget for slides: a custom element, interactive in the editor's preview and the downloaded HTML.
// The PDF can't be clicked, so `@media print` decides what it shows there instead: the curve at the rate set.
customElements.define(
  "growth-chart",
  class extends HTMLElement {
    connectedCallback() {
      const periods = 20;
      const root = this.attachShadow({ mode: "open" });
      root.innerHTML = `<style>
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
          <path /><text x="8" y="16"></text><text x="1000" y="170" text-anchor="end">${periods} periods</text>
        </svg>
        <label><span></span><input type="range" min="1" max="50" value="10" /></label>`;
      const [path, input, max, summary] = ["path", "input", "text", "span"].map((s) => root.querySelector(s));
      const update = () => {
        const rate = input.value / 100;
        const final = (1 + rate) ** periods;
        const factor = `×${final.toFixed(final < 10 ? 1 : 0)}`;
        const points = Array.from({ length: periods * 5 + 1 }, (_, i) => {
          const t = i / 5;
          return `${(t / periods) * 1000},${180 - (((1 + rate) ** t - 1) / (final - 1)) * 180}`;
        });
        path.setAttribute("d", `M${points.join("L")}`);
        max.textContent = factor;
        summary.textContent = `${input.value}% per period: ${factor} after ${periods}`;
      };
      input.oninput = update;
      update();
    }
  },
);
