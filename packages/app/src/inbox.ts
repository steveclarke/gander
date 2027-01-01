import type { InboxEntry, PrSummary } from "@gander/shared";
import type { Eligibility } from "./main/inbox-eligibility.js";

export interface InboxKey {
  repoId: string;
  prNumber: number;
}

export interface InboxSource {
  observedAt: number | null;
  error: string | null;
}

export interface InboxRow extends InboxKey, Eligibility {
  pr: PrSummary;
  updatedAt: string;
  checks: string | null | "unknown";
  review: InboxEntry | null;
  github: InboxSource;
  service: InboxSource;
  content: InboxSource;
  supportsFinish: boolean;
}

export interface InboxSnapshot {
  sequence: number;
  viewer: string | null;
  rows: InboxRow[];
  repositories: Record<string, InboxSource>;
}

export type InboxRefresh = "all" | "service" | "force";
