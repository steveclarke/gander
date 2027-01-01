// @vitest-environment jsdom
import { shallowMount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import type { InboxSnapshot } from "../../../inbox.js";
import PullRequestsView from "./PullRequestsView.vue";

const snapshot = (overrides: Partial<InboxSnapshot> = {}): InboxSnapshot => ({
  sequence: 0, viewer: null, rows: [], repositories: {}, liveRepositories: {}, ...overrides,
});

describe("Pull Requests list status", () => {
  it("shows loading until the first empty GitHub answer arrives", async () => {
    const wrapper = shallowMount(PullRequestsView, { props: { snapshot: snapshot(), selected: null, checking: false, checkedText: "" } });
    expect(wrapper.text()).toContain("Loading pull requests…");
    expect(wrapper.text()).not.toContain("No open pull requests");
    await wrapper.setProps({ snapshot: snapshot({ sequence: 1, refreshing: true }) });
    expect(wrapper.text()).toContain("Loading pull requests…");
    await wrapper.setProps({ snapshot: snapshot({ sequence: 1, repositories: { "example/atlas": { observedAt: 1, error: null } } }) });
    expect(wrapper.text()).toContain("No open pull requests");
    expect(wrapper.text()).not.toContain("Loading pull requests…");
    await wrapper.setProps({ snapshot: snapshot({ sequence: 2, refreshing: true, repositories: { "example/atlas": { observedAt: 1, error: null } } }) });
    expect(wrapper.text()).toContain("No open pull requests");
    wrapper.unmount();
  });

  it("says which repository could not be fetched and why", () => {
    const failed = snapshot({ sequence: 1, repositories: { "example/atlas": { observedAt: null, error: "No GitHub token. Add one in Settings" } } });
    const wrapper = shallowMount(PullRequestsView, { props: { snapshot: failed, selected: null, checking: false, checkedText: "" } });
    expect(wrapper.get(".problem").text()).toContain("Sign in to GitHub for atlas.");
    expect(wrapper.get(".problem p").attributes("title")).toContain("No GitHub token. Add one in Settings");
    expect(wrapper.text()).not.toContain("No open pull requests");
    wrapper.unmount();
  });

  it("names a failed sign-in or review server separately and keeps the diagnostic on hover", () => {
    const source = { observedAt: 1, error: null };
    const serviceError = "Review server returned 503";
    const failed = snapshot({
      sequence: 1, repositories: { "example/atlas": source, "example/beacon": { observedAt: null, error: "Repository forbidden" } },
      rows: [{
        repoId: "example/atlas", prNumber: 1, pr: { githubId: "PR_fixture_1", number: 1, title: "Review a fixture change", body: "", draft: false, baseRef: "main", headRef: "feature", baseSha: "a", headSha: "b", stack: null, owner: null },
        createdAt: "2026-01-01T00:00:00Z", state: "OPEN", label: null, progress: { done: 0, total: 2, finished: false }, checks: null, review: null, github: source, service: { observedAt: 1, error: serviceError }, content: source, supportsFinish: true,
      }],
    });
    const wrapper = shallowMount(PullRequestsView, { props: { snapshot: failed, selected: null, checking: false, checkedText: "" } });
    const problems = wrapper.findAll(".problem p");
    expect(problems[0]!.text()).toBe("This sign-in cannot see beacon.");
    expect(problems[0]!.attributes("title")).toBe("Repository forbidden");
    expect(problems[1]!.text()).toBe("The review server did not answer for atlas.");
    expect(problems[1]!.attributes("title")).toBe(serviceError);
    wrapper.unmount();
  });
});
