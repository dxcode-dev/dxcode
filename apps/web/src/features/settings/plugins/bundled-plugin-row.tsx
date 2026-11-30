import type { BundledPluginData } from "@dx/api";
import { Info } from "lucide-react";
import * as React from "react";
import { DxWordmark } from "../../../shared/brand/dx-wordmark.js";
import { Button } from "../../../shared/ui/button.js";
import { ConfirmDialog } from "../../../shared/ui/confirm-dialog.js";
import {
  DialogContent,
  DialogDescription,
  DialogRoot,
  DialogTitle,
} from "../../../shared/ui/dialog.js";
import { SettingsToggle } from "../settings-primitives.js";

/**
 * One of dx's own features shipped as a plugin, such as Artifacts. A
 * workspace admin turns it on or off for everyone in the workspace; turning
 * it off asks first. A personal page shows whether it is on, with no switch:
 * only a workspace decides. Details lists what it adds, from its manifest.
 */
export function BundledPluginRow({
  plugin,
  scope,
  canUpdate,
  busy,
  onEnablement,
}: {
  readonly plugin: BundledPluginData;
  readonly scope: "personal" | "workspace";
  readonly canUpdate: boolean;
  readonly busy: boolean;
  /** Saves the choice; resolves true once it is saved. */
  readonly onEnablement: (on: boolean) => Promise<boolean>;
}) {
  const [confirmingOff, setConfirmingOff] = React.useState(false);
  const [details, setDetails] = React.useState(false);
  const finalFocus = React.useRef<HTMLButtonElement | null>(null);
  return (
    <div className="first-party-plugin-row">
      <span className="first-party-plugin-creator">
        <DxWordmark size="small" />
      </span>
      <strong>{plugin.displayName}</strong>
      {scope === "workspace" ? (
        <SettingsToggle
          checked={plugin.on}
          disabled={!canUpdate || busy}
          label={`${plugin.displayName} ${plugin.on ? "on" : "off"}`}
          onCheckedChange={(checked) => {
            if (checked) void onEnablement(true);
            else setConfirmingOff(true);
          }}
        />
      ) : (
        <span className="first-party-plugin-state">
          {plugin.on ? "On" : "Off for your workspace"}
        </span>
      )}
      <Button
        ref={finalFocus}
        size="icon-xs"
        variant="ghost"
        aria-label={`${plugin.displayName} details`}
        onClick={() => setDetails(true)}
      >
        <Info />
      </Button>
      <ConfirmDialog
        open={confirmingOff}
        onOpenChange={setConfirmingOff}
        title={`Turn off ${plugin.displayName} for this workspace?`}
        description={`Everyone in the workspace loses its places and the agent loses its tool. Nothing is deleted: turning it back on brings everything back.`}
        confirmLabel="Turn off"
        destructive
        pending={busy}
        onConfirm={async () => {
          if (await onEnablement(false)) setConfirmingOff(false);
        }}
      />
      <DialogRoot open={details} onOpenChange={setDetails}>
        {details ? (
          <DialogContent
            finalFocus={finalFocus}
            className="first-party-plugin-dialog bundled-plugin-details"
          >
            <DialogTitle>{plugin.displayName}</DialogTitle>
            <DialogDescription>{plugin.description}</DialogDescription>
            <h3>What it adds</h3>
            <ul>
              {plugin.adds.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
            <p className="bundled-plugin-source">
              Built into dx · {plugin.name} {plugin.version}
            </p>
          </DialogContent>
        ) : null}
      </DialogRoot>
    </div>
  );
}
