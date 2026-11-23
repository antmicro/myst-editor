import {
  lineNumbers,
  highlightSpecialChars,
  drawSelection,
  dropCursor,
  rectangularSelection,
  crosshairCursor,
  keymap,
  ViewPlugin,
} from "@codemirror/view";
import { Annotation, Compartment, EditorSelection, EditorState, Prec } from "@codemirror/state";
import { EditorView } from "codemirror";
import { yCollab } from "y-codemirror.next";
import { markdown } from "@codemirror/lang-markdown";
import { indentWithTab, redo, history, defaultKeymap, historyKeymap } from "@codemirror/commands";
import spellcheck from "./spellchecker";
import { commentExtension } from "../comments";
import { commentAuthoring } from "../comments/lineAuthors";
import {
  foldEffect,
  unfoldEffect,
  foldable,
  foldGutter,
  indentOnInput,
  syntaxHighlighting,
  bracketMatching,
  foldKeymap,
  HighlightStyle,
  forceParsing,
} from "@codemirror/language";
import { syncPreviewWithCursor } from "./syncDualPane";
import { cursorIndicator } from "./cursorIndicator";
import { yaml, yamlFrontmatter } from "@codemirror/lang-yaml";
import { collabClientFacet, ySync } from "./collab";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { autocompletion, completionKeymap } from "@codemirror/autocomplete";
import { lintKeymap } from "@codemirror/lint";
import { yamlLSPExtension } from "./yamlLSPExtension";
import { CollaborationClient } from "../collaboration";
import { inlinePreview } from "./inlinePreview";
import { Autolink, Strikethrough } from "@lezer/markdown";
import { checkboxParser, colonFencedCodeParser, customTransformsParser, roleParser, tableParser } from "./lezerMarkdownExtensions";
import { trackHeadings } from "./trackHeadings";
import { highlightFocusedActiveLine } from "./activeLineHighlight";
import { classHighlighter, tags } from "@lezer/highlight";
import { loggerFacet } from "../logger";
import { FOLD_MARKER } from "../text";
import { criticHistory, criticMarkup, suggestMode } from "./criticMarkup";
import { reviewStateExtension, suggestionsTypingExtension } from "./review";
import { tooltipSelection } from "./tooltipSelection";
export { collabClientFacet };

const getRelativeCursorLocation = (view) => {
  const { from } = view.state.selection.main;
  const line = view.state.doc.lineAt(from);
  return { line: line.number, ch: from - line.from };
};

const restoreCursorLocation = (view, location) => {
  if (location == undefined || location.line == undefined || location.ch == undefined) return;
  const lineNum = Math.min(view.state.doc.lines, location.line);
  const line = view.state.doc.line(lineNum);
  const pos = Math.min(view.state.doc.length, line.from + location.ch);
  view.dispatch({
    selection: { anchor: pos, head: pos },
    scrollIntoView: true,
  });
};

export const folded = (update) => update.transactions.some((t) => t.effects.some((e) => e.is(foldEffect) || e.is(unfoldEffect)));

/** Marks folds which the editor performs on its own, so that they are not treated as user actions. */
export const programmaticFold = Annotation.define();

const syntaxHighlight = HighlightStyle.define([
  { tag: [tags.heading, tags.strong], fontWeight: "bold" },
  { tag: [tags.link, tags.url], textDecoration: "underline", color: "var(--accent-dark)" },
  { tag: tags.macroName, color: "var(--accent-dark)" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.meta, color: "darkgrey" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strikethrough, textDecoration: "line-through" },
  { tag: tags.keyword, color: "#708" },
  { tag: tags.literal, color: "#164" },
  { tag: tags.string, color: "var(--string-fg)" },
  { tag: tags.deleted, background: "var(--deleted-bg)", textDecoration: "line-through" },
  { tag: tags.inserted, background: "var(--inserted-bg)", textDecoration: "underline" },
  { tag: [tags.regexp, tags.escape, tags.special(tags.string)], color: "#e40" },
  { tag: tags.definition(tags.variableName), color: "#00f" },
  { tag: tags.local(tags.variableName), color: "#30a" },
  { tag: [tags.typeName, tags.namespace], color: "#085" },
  { tag: tags.className, color: "#167" },
  { tag: tags.special(tags.variableName), color: "#256" },
  { tag: tags.definition(tags.propertyName), color: "var(--accent-dark)" },
  { tag: tags.comment, color: "var(--string-fg)" },
  { tag: tags.invalid, color: "#f00" },
]);

export const lineNumbersCompartment = new Compartment();
export const suggestionsCompartment = new Compartment();
export const multipleSelectionsCompartment = new Compartment();

export class ExtensionBuilder {
  constructor(base = []) {
    this.important = [EditorState.lineSeparator.of("\n")];
    this.base = [...base];
    this.extensions = ExtensionBuilder.defaultPlugins();
  }

  static basicSetup() {
    return new ExtensionBuilder([
      foldGutter({
        markerDOM: (open) => {
          const marker = document.createElement("span");
          marker.className = "cm-foldMarker";
          marker.dataset.fold = open ? "open" : "closed";
          marker.title = open ? "Fold line" : "Unfold line";
          // Folding is handled on `click`, so suppressing the focus shift here is safe. Without it
          // the editor blurs and refocuses, and inline mode rerenders the line under the cursor.
          marker.addEventListener("mousedown", (ev) => ev.preventDefault());
          return marker;
        },
      }),
      dropCursor(),
      multipleSelectionsCompartment.of(EditorState.allowMultipleSelections.of(true)),
      indentOnInput(),
      bracketMatching(),
      autocompletion(),
      rectangularSelection(),
      crosshairCursor(),
      highlightSelectionMatches(),
      keymap.of([...historyKeymap, ...searchKeymap, ...foldKeymap, ...completionKeymap, ...lintKeymap]),
    ]);
  }

  static codeLanguage(name) {
    if (name == "yaml") {
      return yaml().language;
    }
  }

  static defaultPlugins() {
    return [
      EditorView.lineWrapping,
      highlightSpecialChars(),
      drawSelection(),
      syntaxHighlighting(classHighlighter),
      syntaxHighlighting(syntaxHighlight),
      highlightFocusedActiveLine,
      keymap.of(defaultKeymap),
      keymap.of([indentWithTab, { key: "Mod-Z", run: redo }]),
    ];
  }

  useLanguage(lang, transforms) {
    const transformParser = customTransformsParser(transforms);
    if (lang === "markdown") {
      const md = markdown({
        codeLanguages: ExtensionBuilder.codeLanguage,
        addKeymap: false,
        extensions: [Autolink, Strikethrough, colonFencedCodeParser, checkboxParser, tableParser, roleParser, transformParser],
      });
      this.extensions.push(yamlFrontmatter({ content: md.language }), md);
    } else if (lang === "yaml") {
      this.extensions.push(
        yaml({
          extensions: [transformParser],
        }),
      );
    } else {
      console.warn(`Unsupported language string in argument to useLanguage(): ${lang}.`);
    }
    return this;
  }

  useLineNumbers() {
    this.base.unshift(lineNumbersCompartment.of(lineNumbers()));
    return this;
  }

  useLineMap(text) {
    this.extensions.push(
      ViewPlugin.define(() => ({
        update(update) {
          if (update.docChanged) text.shiftLineMap(update);
        },
      })),
    );
    return this;
  }

  disable(keys) {
    this.base.push(Prec.highest(keymap.of(keys.map((key) => ({ key, run: () => true })))));
    return this;
  }

  addUpdateListener(f) {
    this.extensions.push(EditorView.updateListener.of(f));
    return this;
  }

  useSpellcheck(opts) {
    this.extensions.push(spellcheck(opts));
    return this;
  }

  useCompartment(compartment, opts) {
    this.extensions.push(compartment.of(opts));
    return this;
  }

  useComments({ ycomments }) {
    this.important.push(commentExtension(ycomments));
    return this;
  }

  useRemoveSelectionOnBlur() {
    this.extensions.push(
      EditorView.domEventHandlers({
        blur(_, /** @type {EditorView} */ view) {
          const head = view.state.selection.main.head;

          // It is not possible to dispatch a CodeMirror update during an update listener. Putting the dispatch in a setTimeout with timeout ms set to 0 circumvents this.
          setTimeout(() => {
            view.dispatch({
              selection: EditorSelection.create([EditorSelection.range(head, head)]),
            });
          }, 0);
        },
      }),
    );

    return this;
  }

  showCommentLineAuthors(lineAuthors) {
    this.important.push(commentAuthoring(lineAuthors));
    return this;
  }

  useReadonly() {
    this.extensions.push(EditorState.readOnly.of(true));
    return this;
  }

  useDefaultHistory() {
    this.base.push(history());
    return this;
  }

  useSyncPreviewWithCursor({ text, lastTyped }) {
    this.extensions.push(syncPreviewWithCursor(text, lastTyped));
    return this;
  }

  useCursorIndicator({ text }) {
    this.extensions.push(cursorIndicator(text));
    return this;
  }

  /**
   * @param {{ collabClient: CollaborationClient, editorView: EditorView }}
   */
  useCollaboration({ collabClient, editorView }) {
    const collab = yCollab(collabClient.ytext, collabClient.provider.awareness, { undoManager: collabClient.undoManager });
    collab[1] = ySync;
    this.extensions.push(collab);
    this.extensions.push(collabClientFacet.of(collabClient));

    if (collabClient.undoManager) {
      collabClient.undoManager.on("stack-item-added", (event) => {
        event.stackItem.meta.set("cursor-location", getRelativeCursorLocation(editorView.value));
      });
      collabClient.undoManager.on("stack-item-popped", (event) => {
        restoreCursorLocation(editorView.value, event.stackItem.meta.get("cursor-location"));
      });

      this.extensions.push(
        keymap.of([
          { key: "Mod-z", run: () => collabClient.undoManager.undo(), preventDefault: true },
          { key: "Mod-y", run: () => collabClient.undoManager.redo(), preventDefault: true },
          { key: "Mod-Z", run: () => collabClient.undoManager.redo(), preventDefault: true },
        ]),
      );
    }
    return this;
  }

  // This is added due to a bug with Chrome and Codemirror, where folding a section will sometimes scroll to that section.
  useFixFoldingScroll(focusScroll) {
    this.extensions.push(
      EditorState.transactionFilter.of((tr) => {
        if (tr.effects.some((e) => e.is(foldEffect) || e.is(unfoldEffect))) {
          focusScroll.current = window.scrollY;
        }
        return tr;
      }),
      EditorView.updateListener.of((update) => {
        if (!folded(update) || focusScroll.current == null) return;
        window.scrollTo({ top: focusScroll.current });
        focusScroll.current = null;
      }),
    );

    return this;
  }

  /** @param {(b: ExtensionBuilder) => ExtensionBuilder} extender  */
  if(condition, extender) {
    if (condition) {
      return extender(this);
    }
    return this;
  }

  useMoveCursorAfterFold() {
    this.extensions.push(
      EditorState.transactionFilter.of((tr) => {
        if (tr.effects.some((e) => e.is(foldEffect))) {
          const { from, to } = tr.effects[0].value;
          const { head } = tr.startState.selection.main;
          if (head >= from && head <= to) {
            tr.selection = EditorSelection.create([EditorSelection.range(from, from)]);
          }
        }

        return tr;
      }),
      EditorView.updateListener.of((update) => {
        if (!folded(update)) return;
        // Folds done on startup would otherwise make the editor steal focus as soon as it loads.
        if (update.transactions.some((tr) => tr.annotation(programmaticFold))) return;
        update.view.focus();
      }),
    );
    return this;
  }

  useYamlLSPExtension(schema, editorView, linter, lang) {
    if (lang !== "markdown" && lang !== "yaml") {
      console.warn(`Unsupported language string in argument to useLanguage(): ${lang}.`);
      return this;
    }

    this.extensions.push(yamlLSPExtension(schema, editorView, linter, lang));
    return this;
  }

  useInlinePreview(text, options, editorView) {
    this.extensions.push(inlinePreview(text, options, editorView));
    return this;
  }

  useTrackHeadings(headings) {
    this.extensions.push(trackHeadings(headings));
    return this;
  }

  useExceptionSink(error) {
    this.extensions.push(
      EditorView.exceptionSink.of((e) => {
        if (error.value) return;
        const err = e instanceof Error ? e : new Error(e.toString());
        console.error(err);
        error.value = { src: "exceptionSink", error: err };
      }),
    );
    return this;
  }

  useLogger(logger) {
    this.extensions.push(loggerFacet.of(logger));
    return this;
  }

  useCmDarkTheme() {
    this.extensions.push(EditorView.darkTheme.of(true));
    return this;
  }

  useCriticMarkup() {
    this.extensions.push([criticMarkup, criticHistory]);
    return this;
  }

  useSuggestMode() {
    this.extensions.push(suggestMode);
    return this;
  }

  useReview(reviewItemsStore, showComments = true, reviewSidebarExpanded = false, reviewSidebarWide = false, avatarCrossorigin = null) {
    this.extensions.push(reviewStateExtension(reviewItemsStore, showComments, reviewSidebarExpanded, reviewSidebarWide, avatarCrossorigin));
    return this;
  }

  useSuggestions(enabled) {
    this.extensions.push(suggestionsCompartment.of(enabled ? suggestionsTypingExtension : []));
    return this;
  }

  useTooltipSelection(onSelect) {
    this.extensions.push(tooltipSelection(onSelect));
    return this;
  }

  create() {
    return [...this.important, ...this.base, ...this.extensions];
  }
}

/** This function folds all top level syntax nodes, while skiping a number of them defined by the `skip` parameter */
export function skipAndFoldAll(/** @type {EditorView} */ view, skip = 0) {
  let { state } = view;
  let effects = [];
  let nProcessedFoldables = 0;
  for (let pos = 0; pos < state.doc.length; ) {
    let line = view.lineBlockAt(pos),
      range = foldable(state, line.from, line.to);
    if (range && nProcessedFoldables >= skip) {
      effects.push(foldEffect.of(range));
    }
    pos = (range ? view.lineBlockAt(range.to) : line).to + 1;
    if (range) nProcessedFoldables++;
  }
  if (effects.length) view.dispatch({ effects, annotations: programmaticFold.of(true) });
}

/** Folds any ATX heading line ending in `(^)` (e.g. `## Section (^)`), so it starts collapsed.
 * Runs once, at editor creation, same timing as `skipAndFoldAll`/`unfoldedHeadings` above.
 *
 * `foldable()` reads a cached parse tree that, this soon after editor creation, may not have
 * reached a marker deep in a large document yet. `forceParsing` parses forward and resyncs that
 * cache (bounded to 300ms — a one-time cost at editor open, not a per-keystroke one), so the
 * plain `foldable()` lookup below then sees a complete tree. */
export function foldMarkedHeadings(/** @type {EditorView} */ view) {
  forceParsing(view, view.state.doc.length, 300);

  const { state } = view;
  const effects = [];
  for (let lineNo = 1; lineNo <= state.doc.lines; lineNo++) {
    const line = state.doc.line(lineNo);
    if (!/^#{1,6}\s/.test(line.text) || !FOLD_MARKER.test(line.text)) continue;
    const range = foldable(state, line.from, line.to);
    if (range) effects.push(foldEffect.of(range));
  }
  if (effects.length) view.dispatch({ effects, annotations: programmaticFold.of(true) });
}
