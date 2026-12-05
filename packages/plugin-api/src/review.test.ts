import { describe, expect, it } from "vitest";
import { PLUGIN_OPERATIONS } from "./operations.js";
import {
  CONVERSATIONS_RECEIVE_REVIEW,
  PLUGIN_PERMISSION_REVIEW,
} from "./permission-reviews.js";

// The install review's sentences live apart from the operation table so a
// screen that shows a review loads no schemas (permission-reviews.ts). Ways
// that could go wrong: a permission's sentence differs from what its
// operations say, so the review promises one thing and the table another;
// a new permission's operations get no review line.

describe("the install review's sentence for each permission", () => {
  it("is the sentence the table's operations under that permission name", () => {
    for (const [name, operation] of Object.entries(PLUGIN_OPERATIONS)) {
      const permission = (operation as { readonly permission?: string })
        .permission as keyof typeof PLUGIN_PERMISSION_REVIEW | undefined;
      if (permission === undefined) continue;
      expect(
        PLUGIN_PERMISSION_REVIEW[permission]?.install,
        `${name} under ${permission}`,
      ).toBe(operation.review);
    }
    expect(CONVERSATIONS_RECEIVE_REVIEW).toBe(
      PLUGIN_OPERATIONS["conversations.receive"].review,
    );
  });
});
