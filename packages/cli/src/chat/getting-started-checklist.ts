/** The small, honest checklist shown when first-run setup reaches its final step. */
export interface GettingStartedChecklistItem {
  readonly label: string;
  readonly command: string;
  readonly complete: boolean;
}

export function gettingStartedChecklist(
  providerConfigured: boolean,
): readonly GettingStartedChecklistItem[] {
  return [
    { label: "Connect a model", command: "/login", complete: providerConfigured },
    { label: "Run work with a team", command: "/workflow · /delegate", complete: false },
    { label: "Finish and review the unit", command: "/review · /handoff", complete: false },
    { label: "Keep lessons for the next project", command: "/memory · /correct", complete: false },
  ];
}
