import { SourceControlAccessDenied } from "@dx/domain";

export type SourceOwner = {
  readonly scope: "personal" | "workspace";
  readonly id: string;
};

export const sourceAccessDenied = (
  reason: ConstructorParameters<typeof SourceControlAccessDenied>[0]["reason"],
  action: ConstructorParameters<typeof SourceControlAccessDenied>[0]["action"],
) => new SourceControlAccessDenied({ reason, action });
