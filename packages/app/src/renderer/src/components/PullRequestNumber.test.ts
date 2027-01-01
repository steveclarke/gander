// @vitest-environment jsdom
import { shallowMount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import type { InboxRow, InboxSnapshot } from "../../../inbox.js";
import PullRequestNumber from "./PullRequestNumber.vue";
import PullRequestsView from "./PullRequestsView.vue";
import PullRequestPicker from "./PullRequestPicker.vue";
import TopBar from "./TopBar.vue";

if (!HTMLDialogElement.prototype.showModal) HTMLDialogElement.prototype.showModal = function () { this.open = true; };
if (!HTMLDialogElement.prototype.close) HTMLDialogElement.prototype.close = function () { this.open = false; };
const source = { observedAt: 1, error: null };
const row: InboxRow = {
  repoId: "example/atlas", prNumber: 123, state: "OPEN", createdAt: "2026-01-01T00:00:00Z", label: "Approved",
  progress: { done: 0, total: 2, finished: false }, checks: null, review: null, github: source, service: source, content: source, supportsFinish: true,
  pr: { githubId: "fixture", number: 123, title: "Review this change", body: "", draft: false, baseRef: "main", headRef: "feature", baseSha: "a", headSha: "b", stack: null, owner: { login: "mira", name: "Mira Quill", avatarUrl: null, isBot: false } },
};
const snapshot: InboxSnapshot = { sequence: 1, viewer: null, rows: [row], repositories: { [row.repoId]: source }, liveRepositories: {} };
const global = { stubs: { PullRequestNumber: false } };

describe("pull request number", () => {
  it("renders the isolated number component in all three surfaces", () => {
    const list = shallowMount(PullRequestsView, { props: { snapshot, selected: row, checking: false, checkedText: "" }, global });
    const picker = shallowMount(PullRequestPicker, { props: { rows: [row], current: row }, global });
    const top = shallowMount(TopBar, { props: { project: "atlas", number: 123, title: row.pr.title, reviewKey: null, open: 1, back: null, forward: null, leftOpen: true, rightOpen: false, hasLeft: true, hasRight: false, pickerOpen: false, integratedTitleBar: false }, global });
    for (const wrapper of [list, picker, top]) {
      const number = wrapper.getComponent(PullRequestNumber);
      expect(number.text()).toBe("#123");
      expect(number.classes()).toContain("pull-request-number");
      expect(number.element.parentElement?.textContent).toContain("atlas #123");
      expect(number.element.parentElement?.getAttribute("style")).toBeNull();
      wrapper.unmount();
    }
  });
});
