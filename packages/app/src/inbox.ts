import type { InboxEntry, PrSummary, PrView, PrFile, Note } from "@gander/shared";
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
  refreshing?: boolean;
  viewer: string | null;
  rows: InboxRow[];
  repositories: Record<string, InboxSource>;
}

export interface InboxPreview { key: InboxKey; view: PrView; }

export type InboxRefresh = "all" | "service";

export interface FinishInboxRequest {
  key: InboxKey;
  reviewSessionId: string;
  headSha: string;
  baseSha: string;
  reviewVersion: number;
  handoffRevision: number;
  notes: Note[];
  scope?: string;
  files: PrFile[];
}

export interface FinishInboxResult {
  finished: InboxEntry | null;
  next: { key: InboxKey; view: PrView } | null;
  nextError?: string;
}
