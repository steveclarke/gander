// @vitest-environment jsdom
import { reactive } from "vue";
import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import type { Store } from "../store.js";
import NoteCapture from "./NoteCapture.vue";

const store = { openingPrNumber: null } as Store;

function noteDraft(path: string | null, line: number | null) {
  return reactive({
    reviewKey: "acme/atlas#1",
    target: { path, line },
    text: "",
    saving: false,
    save: vi.fn(async () => {}),
    discard: vi.fn(),
  });
}

describe("NoteCapture", () => {
  it("opens as a compact, non-modal writing surface with a visible target", () => {
    const wrapper = mount(NoteCapture, {
      props: { store, draft: noteDraft("src/review.ts", 12) },
    });

    const note = wrapper.get("textarea");
    expect(note.attributes("rows")).toBe("4");
    expect(note.attributes("aria-label")).toBe("Note text");
    expect(note.attributes("aria-describedby")).toBe("note-capture-hint");
    expect(wrapper.get("form").attributes("role")).toBe("form");
    expect(wrapper.find("[role='dialog']").exists()).toBe(false);
    expect(wrapper.get("button.target").text()).toBe("review.ts:12");
    expect(wrapper.text()).toContain("src/review.ts");
    wrapper.unmount();
  });

  it("edits and submits the supplied draft", async () => {
    const draft = noteDraft("reviewed-file.ts", 17);
    const wrapper = mount(NoteCapture, { props: { store, draft } });

    expect(wrapper.get("button.target").text()).toBe("reviewed-file.ts:17");
    await wrapper.get("textarea").setValue("Keep this anchor");
    await wrapper.get("form").trigger("submit");

    expect(draft.text).toBe("Keep this anchor");
    expect(draft.save).toHaveBeenCalledOnce();
    expect(draft.discard).not.toHaveBeenCalled();
  });

  it("offers mouse controls for saving and cancelling", async () => {
    const draft = noteDraft("src/review.ts", 12);
    const wrapper = mount(NoteCapture, { props: { store, draft }, attachTo: document.body });

    const save = wrapper.get("button.save");
    expect(save.text()).toBe("Save");
    expect(save.attributes("disabled")).toBeDefined();
    await wrapper.get("textarea").setValue("Review this with a mouse");
    expect(save.attributes("disabled")).toBeUndefined();
    (save.element as HTMLButtonElement).click();
    await flushPromises();
    expect(draft.save).toHaveBeenCalledOnce();

    await wrapper.get("button.cancel").trigger("click");
    expect(draft.discard).toHaveBeenCalledOnce();
    expect(draft.save).toHaveBeenCalledOnce();
    wrapper.unmount();
  });

  it("supports a pull-request-level target", async () => {
    const draft = noteDraft(null, null);
    const wrapper = mount(NoteCapture, { props: { store, draft } });

    await wrapper.get("textarea").setValue("Across the whole PR");
    await wrapper.get("form").trigger("submit");

    expect(wrapper.get(".target-label").text()).toBe("This pull request");
    expect(draft.save).toHaveBeenCalledOnce();
  });

  it("returns to its frozen file and line without changing the draft", async () => {
    const draft = noteDraft("src/review.ts", 12);
    const wrapper = mount(NoteCapture, { props: { store, draft } });

    await wrapper.get("textarea").setValue("Keep this draft");
    await wrapper.get("button.target").trigger("click");

    expect(wrapper.emitted("navigate")).toEqual([[draft.target]]);
    expect(draft.text).toBe("Keep this draft");
  });
});
