// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it } from "vitest";
import PanelRail from "./PanelRail.vue";
import { isOnTop, moveView, panels, resetPanels, setKeep, show, viewsOn } from "../panels.js";

describe("review workbench panels", () => {
  beforeEach(() => resetPanels("pulls"));

  it("offers the full-height list, files and local views in the left rail", async () => {
    const wrapper = mount(PanelRail, { props: { side: "left", badge: 4, settingsOpen: false, keys: { pulls: "Q" } } });
    expect(wrapper.findAll("[data-view]").map(button => button.attributes("data-view"))).toEqual(["pulls", "review", "explorer", "changes"]);
    expect(wrapper.get('[data-view="pulls"]').attributes("aria-label")).toBe("Pull Requests (Q), 4 need you");
    await wrapper.get('[data-view="review"]').trigger("click");
    expect(wrapper.emitted("choose")).toEqual([["review"]]);
    show("review");
    expect(isOnTop("review")).toBe(true);
    expect(isOnTop("pulls")).toBe(false);
    wrapper.unmount();
  });

  it("moves a focused panel across sides and remembers the placement", async () => {
    const wrapper = mount(PanelRail, { props: { side: "left", badge: null, keys: {} } });
    await wrapper.get('[data-view="pulls"]').trigger("keydown", { altKey: true, key: "ArrowRight" });
    expect(wrapper.emitted("move")).toEqual([["pulls", "right", null]]);
    moveView("pulls", "right", null, () => "review");
    expect(viewsOn("right")).toEqual(["pulls"]);
    expect(panels.docked).toEqual({ left: "review", right: "pulls" });
    expect(JSON.parse(localStorage.getItem("gander.panels")!).side.pulls).toBe("right");
    setKeep("pulls", false);
    expect(panels.floating.right).toBe("pulls");
    expect(JSON.parse(localStorage.getItem("gander.panels")!).keep.pulls).toBe(false);
    resetPanels("review");
    expect(viewsOn("right")).toEqual([]);
    expect(isOnTop("review")).toBe(true);
    wrapper.unmount();
  });
});
