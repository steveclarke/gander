import type { editor } from "monaco-editor";
import type { Note } from "@gander/shared";

/**
 * The answers to the reviewer's own notes, each under the line its note is on, as VS Code
 * shows a comment thread. The zone holds the space; the widget over it takes the clicks.
 */
interface Shown { zone: editor.IViewZone; id: string; widget: editor.IOverlayWidget; node: HTMLElement }

const words = (kind: string, text: string): HTMLElement => {
  const line = document.createElement("p"), who = document.createElement("span");
  who.className = "who";
  who.textContent = kind;
  line.append(who, text);
  return line;
};

export function answerZones(ed: editor.ICodeEditor, accept: (note: Note, accepted: boolean) => void): { show(notes: Note[]): void } {
  const shown = new Map<number, Shown>();
  const place = (node: HTMLElement): void => {
    const layout = ed.getLayoutInfo();
    node.style.left = `${layout.contentLeft}px`;
    node.style.width = `${layout.contentWidth - layout.verticalScrollbarWidth}px`;
  };
  const measure = (item: Shown): void => {
    const height = item.node.offsetHeight;
    if (!height || item.zone.heightInPx === height) return;
    item.zone.heightInPx = height;
    ed.changeViewZones(zones => zones.layoutZone(item.id));
  };
  function fill(node: HTMLElement, note: Note): void {
    const accepted = note.state === "resolved";
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = accepted ? "Take Back" : "Accept";
    button.title = accepted ? "Go back to not having accepted this answer" : "Accept this answer";
    button.addEventListener("click", () => accept(note, !accepted));
    const foot = document.createElement("p");
    foot.className = "foot";
    if (accepted) foot.append("Accepted");
    foot.append(button);
    node.classList.toggle("accepted", accepted);
    node.replaceChildren(words("Your note", note.text), words("Answer", note.summary ?? ""), foot);
  }
  ed.onDidLayoutChange(() => { for (const item of shown.values()) { place(item.node); measure(item); } });
  return {
    show(notes) {
      for (const [id, item] of shown) {
        if (notes.some(note => note.id === id)) continue;
        ed.changeViewZones(zones => zones.removeZone(item.id));
        ed.removeOverlayWidget(item.widget);
        shown.delete(id);
      }
      for (const note of notes) {
        const before = shown.get(note.id);
        if (before) { fill(before.node, note); measure(before); continue; }
        const node = document.createElement("div");
        node.className = "gander-answer";
        node.setAttribute("role", "group");
        node.setAttribute("aria-label", "Answer to your note");
        fill(node, note);
        const widget: editor.IOverlayWidget = { getId: () => `gander-answer-${note.id}`, getDomNode: () => node, getPosition: () => null };
        ed.addOverlayWidget(widget);
        place(node);
        const zone: editor.IViewZone = { afterLineNumber: note.line!, heightInPx: node.offsetHeight || 84, domNode: document.createElement("div"), onDomNodeTop: top => { node.style.top = `${top}px`; } };
        const item: Shown = { zone, id: "", widget, node };
        ed.changeViewZones(zones => { item.id = zones.addZone(zone); });
        shown.set(note.id, item);
      }
    },
  };
}
