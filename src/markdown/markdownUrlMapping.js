import markdownIt from "markdown-it";

const mappedAttrs = ["src", "href"];

export const mapToken = (token, mapFunc) => {
  for (const attrName of mappedAttrs) {
    const attr = token.attrGet(attrName);
    if (!attr) continue;
    const mapped = mapFunc(token.tag, attr);
    // A URL mapped to null is refused: the element is left without it
    if (mapped == null) token.attrs.splice(token.attrIndex(attrName), 1);
    else token.attrSet(attrName, mapped);
  }
};

export function markdownItMapUrls(/** @type {markdownIt} */ md, mapUrl) {
  md.core.ruler.after("inline", "map_urls", (state) => {
    for (const token of state.tokens) {
      mapToken(token, mapUrl);
      token.children?.forEach?.((c) => mapToken(c, mapUrl));
    }
  });
}
