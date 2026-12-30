import { useContext } from "preact/hooks";
import { useComputed, useSignal, useSignalEffect } from "@preact/signals";
import styled from "styled-components";
import { MystState } from "../mystState";

const Frame = styled.iframe`
  width: 100%;
  height: 100%;
  border: 0;
  display: block;
  background: var(--panel-bg);
`;

/** Replaces only the chunks that changed, so that e.g. a widget keeps its state while another slide is edited. */
const shell = (head) => `<!doctype html>
<html><head><meta charset="utf-8"><style id="renderer-css"></style>${head}</head>
<body style="margin:0"><div id="renderer-root"></div><script>
  const root = document.getElementById("renderer-root");
  addEventListener("message", ({ source, data }) => {
    if (source !== parent) return;
    if (data.type === "print") {
      document.title = data.title;
      print();
      return parent.postMessage({ type: "printed" }, "*");
    }
    document.getElementById("renderer-css").textContent = data.css;
    data.chunks.forEach((html, i) => {
      const old = root.children[i];
      if (old?.dataset.html === html) return;
      const tpl = document.createElement("template");
      tpl.innerHTML = html;
      const chunk = tpl.content.firstElementChild ?? document.createElement("div");
      chunk.dataset.html = html;
      old ? old.replaceWith(chunk) : root.append(chunk);
    });
    while (root.children.length > data.chunks.length) root.lastElementChild.remove();
  });
</script></body></html>`;

/** The preview of a custom renderer (the `renderer` option), in a frame which can run the content's scripts
 * (e.g. slide widgets) without reaching the editor: it gets an opaque origin, so no cookies, storage or DOM of the page. */
const RendererPreview = () => {
  const { options, text, rendererFrame } = useContext(MystState);
  const rendered = useSignal(null);
  // Rendering may take a while, e.g. fetching files, so only the result for the latest text is shown
  useSignalEffect(() => {
    let latest = true;
    Promise.resolve(options.renderer.value.render(text.text.value, options.mapUrl.value)).then((r) => latest && (rendered.value = r));
    return () => (latest = false);
  });
  // Only a change of `head` renders the frame again, which then loads anew
  const head = useComputed(() => rendered.value?.head ?? "");
  const loads = useSignal(0);

  useSignalEffect(() => {
    if (!loads.value || !rendered.value) return;
    rendererFrame.peek().contentWindow.postMessage({ type: "render", ...rendered.value }, "*");
  });

  return (
    <Frame
      className="myst-renderer-preview"
      sandbox="allow-scripts allow-modals"
      srcdoc={shell(head.value)}
      ref={(el) => (rendererFrame.value = el)}
      onLoad={() => loads.value++}
    />
  );
};

export default RendererPreview;
