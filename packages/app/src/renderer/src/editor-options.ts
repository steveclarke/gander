import type { editor } from "monaco-editor";
import type { EditorSettings } from "../../settings.js";

export function editorFontOptions(settings: EditorSettings): { fontFamily: string; fontSize: number } {
  return {
    fontFamily: settings.fontFamily,
    fontSize: settings.fontSize,
  };
}

export function diffEditorOptions(settings: EditorSettings): editor.IStandaloneDiffEditorConstructionOptions {
  return {
    renderSideBySide: false,
    readOnly: true,
    glyphMargin: true,
    lineNumbersMinChars: 2,
    lineDecorationsWidth: 6,
    renderOverviewRuler: false,
    scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10 },
    // A short file is not a scrolling one.
    scrollBeyondLastLine: false,
    overviewRulerBorder: false,
    hideCursorInOverviewRuler: true,
    automaticLayout: true,
    hideUnchangedRegions: { enabled: true },
    ...editorFontOptions(settings),
  };
}

export function codeEditorOptions(settings: EditorSettings): editor.IStandaloneEditorConstructionOptions {
  return {
    readOnly: true,
    glyphMargin: true,
    scrollBeyondLastLine: false,
    minimap: { enabled: false },
    automaticLayout: true,
    ...editorFontOptions(settings),
  };
}
