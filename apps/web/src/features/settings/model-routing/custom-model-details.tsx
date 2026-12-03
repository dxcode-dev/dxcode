import { type UseMutationOptions, useMutation } from "@tanstack/react-query";
import { useState } from "react";
import {
  EMPTY_MODEL_SPEC,
  type ModelSpecDraft,
  type ModelSpecValue,
  modelSpecDraft,
  modelSpecOf,
  modelSpecSummary,
} from "../../../shared/model-spec.js";
import { Button } from "../../../shared/ui/button.js";
import {
  DialogContent,
  DialogDescription,
  DialogRoot,
  DialogTitle,
} from "../../../shared/ui/dialog.js";
import { ModelSpecFields } from "../../../shared/ui/model-spec-fields.js";
import {
  type DiscoveredModel,
  parseCustomModelsText,
  withDiscoveredModels,
} from "./custom-models.js";
import {
  type DiscoverModelsRequest,
  failureText,
} from "./model-routing-mutations.js";

/** What dx assumes for a model no catalog lists (UNLISTED_MODEL_CAPABILITIES). */
const ASSUMED: ModelSpecDraft = {
  ...EMPTY_MODEL_SPEC,
  contextWindow: "128K",
  maxTokens: "16K",
};

const modelName = (canonical: string) =>
  canonical.startsWith("custom/")
    ? canonical.slice("custom/".length)
    : canonical;

/**
 * One row per Custom URL model with its details: limits, abilities and
 * price per 1M tokens, edited in a dialog. A model without details runs on
 * the catalog's entry, or dx's assumed limits with no price.
 */
export function CustomModelDetails({
  modelsText,
  specs,
  onSpecs,
  onModelsText,
  discover,
  discoverFrom,
}: {
  /** The models textarea, one model per line. */
  readonly modelsText: string;
  readonly specs: ReadonlyMap<string, ModelSpecValue>;
  readonly onSpecs: (specs: ReadonlyMap<string, ModelSpecValue>) => void;
  readonly onModelsText: (modelsText: string) => void;
  /** Lists the endpoint's models; absent where the page offers no listing. */
  readonly discover?: UseMutationOptions<
    ReadonlyArray<DiscoveredModel>,
    Error,
    DiscoverModelsRequest
  >;
  /** What to list from: undefined until the dialog has an endpoint and key. */
  readonly discoverFrom: DiscoverModelsRequest | undefined;
}) {
  const [editing, setEditing] = useState<string>();
  const [draft, setDraft] = useState<ModelSpecDraft>(ASSUMED);
  const models = parseCustomModelsText(modelsText).models.map(
    ({ canonical }) => canonical,
  );
  const onSpec = (canonical: string, spec: ModelSpecValue | undefined) => {
    const next = new Map(specs);
    if (spec === undefined) next.delete(canonical);
    else next.set(canonical, spec);
    onSpecs(next);
  };
  if (models.length === 0 && discover === undefined) return null;
  const saved = editing === undefined ? undefined : specs.get(editing);
  const spec = modelSpecOf(draft);
  const close = () => setEditing(undefined);
  return (
    <div className="routing-model-details">
      <div className="routing-model-details-header">
        <span className="routing-model-details-label">Model details</span>
      </div>
      {discover === undefined ? null : (
        <FillFromEndpoint
          discover={discover}
          discoverFrom={discoverFrom}
          onDiscovered={(discovered) => {
            const next = withDiscoveredModels(modelsText, specs, discovered);
            onModelsText(next.modelsText);
            onSpecs(next.specs);
            return `The endpoint lists ${discovered.length} model${discovered.length === 1 ? "" : "s"}: added ${next.added}${next.skipped > 0 ? ` (${next.skipped} more past the 100-model limit)` : ""}, details for ${next.detailed}.`;
          }}
        />
      )}
      {models.length === 0 ? null : (
        <ul aria-label="Model details">
          {models.map((canonical) => {
            const current = specs.get(canonical);
            return (
              <li key={canonical}>
                <span className="routing-model-details-copy">
                  <span className="routing-model-details-name">
                    {modelName(canonical)}
                  </span>
                  <span className="routing-model-details-summary">
                    {current === undefined
                      ? "Default limits, no price set"
                      : modelSpecSummary(current)}
                  </span>
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  aria-label={`Details for ${modelName(canonical)}`}
                  onClick={() => {
                    setDraft(
                      current === undefined ? ASSUMED : modelSpecDraft(current),
                    );
                    setEditing(canonical);
                  }}
                >
                  Details
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      <DialogRoot
        open={editing !== undefined}
        onOpenChange={(open) => !open && close()}
      >
        <DialogContent size="md" stacked className="routing-model-spec-dialog">
          <DialogTitle>{modelName(editing ?? "")}</DialogTitle>
          <DialogDescription>
            dx uses these for this model instead of its catalog entry, or the
            128K context and 16K output it assumes for a model no catalog lists.
            Usage shows its cost at this price.
          </DialogDescription>
          <ModelSpecFields
            idPrefix="mr-model-spec"
            legend="Limits and price"
            draft={draft}
            onChange={(change) => setDraft({ ...draft, ...change })}
          />
          <div className="model-routing-dialog-actions">
            {saved === undefined ? null : (
              <Button
                variant="ghost"
                onClick={() => {
                  if (editing !== undefined) onSpec(editing, undefined);
                  close();
                }}
              >
                Use defaults
              </Button>
            )}
            <Button variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button
              disabled={spec === undefined}
              onClick={() => {
                if (editing !== undefined && spec !== undefined)
                  onSpec(editing, spec);
                close();
              }}
            >
              Save details
            </Button>
          </div>
        </DialogContent>
      </DialogRoot>
    </div>
  );
}

/**
 * "Fill from endpoint": lists the endpoint's models and reports what it
 * added, or why the endpoint refused.
 */
function FillFromEndpoint({
  discover,
  discoverFrom,
  onDiscovered,
}: {
  readonly discover: UseMutationOptions<
    ReadonlyArray<DiscoveredModel>,
    Error,
    DiscoverModelsRequest
  >;
  readonly discoverFrom: DiscoverModelsRequest | undefined;
  /** Merges the list in; returns what to tell the person. */
  readonly onDiscovered: (discovered: ReadonlyArray<DiscoveredModel>) => string;
}) {
  const [found, setFound] = useState<string>();
  const listing = useMutation({
    ...discover,
    onSuccess: (discovered) => setFound(onDiscovered(discovered)),
  });
  return (
    <div className="routing-model-fill">
      <Button
        variant="outline"
        size="sm"
        disabled={discoverFrom === undefined}
        busy={listing.isPending}
        title={
          discoverFrom === undefined
            ? "Enter the base URL and API key first."
            : "Add the models the endpoint lists, with the limits and prices it reports."
        }
        onClick={() => {
          setFound(undefined);
          if (discoverFrom !== undefined) listing.mutate(discoverFrom);
        }}
      >
        {listing.isPending ? "Reading…" : "Fill from endpoint"}
      </Button>
      {listing.isError ? (
        <span className="model-routing-field-error" role="alert">
          {failureText(listing.error)}
        </span>
      ) : found === undefined ? null : (
        <span className="routing-model-hint" role="status">
          {found}
        </span>
      )}
    </div>
  );
}
