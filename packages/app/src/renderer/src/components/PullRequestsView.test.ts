// @vitest-environment jsdom
import { shallowMount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import type { InboxSnapshot } from "../../../inbox.js";
import PullRequestsView from "./PullRequestsView.vue";

const snapshot = (overrides: Partial<InboxSnapshot> = {}): InboxSnapshot => ({
  sequence: 0, viewer: null, rows: [], repositories: {}, ...overrides,
});

describe("Pull Requests list status", () => {
  it("shows loading until the first empty GitHub answer arrives", async () => {
    const wrapper = shallowMount(PullRequestsView, { props: { snapshot: snapshot(), selected: null, checking: false, checkedText: "" } });
    expect(wrapper.text()).toContain("Reading pull requests…");
    expect(wrapper.text()).not.toContain("No open pull requests.");
    await wrapper.setProps({ snapshot: snapshot({ sequence: 1, refreshing: true }) });
    expect(wrapper.text()).toContain("Reading pull requests…");
    await wrapper.setProps({ snapshot: snapshot({ sequence: 1, repositories: { "example/atlas": { observedAt: 1, error: null } } }) });
    expect(wrapper.text()).toContain("No open pull requests.");
    expect(wrapper.text()).not.toContain("Reading pull requests…");
    wrapper.unmount();
  });

  it("says which repository could not be fetched and why", () => {
    const failed = snapshot({ sequence: 1, repositories: { "example/atlas": { observedAt: null, error: "No GitHub token. Add one in Settings" } } });
    const wrapper = shallowMount(PullRequestsView, { props: { snapshot: failed, selected: null, checking: false, checkedText: "" } });
    expect(wrapper.get(".problem").text()).toContain("Could not read pull requests.");
    expect(wrapper.get(".problem").text()).toContain("atlas: No GitHub token. Add one in Settings");
    expect(wrapper.text()).not.toContain("No open pull requests.");
    wrapper.unmount();
  });
});
