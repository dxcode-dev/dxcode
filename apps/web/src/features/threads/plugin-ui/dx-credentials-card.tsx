import { KeyRound } from "lucide-react";
import { Button } from "../../../shared/ui/button.js";
import { CommandBlock } from "../../../shared/ui/command-block.js";
import type { ShownCredentials } from "./dx-prompt-card.js";

/**
 * What an applied card made that only the person who applied it sees, such
 * as a trigger's new URLs and the text the agent prepared with them in
 * place (a Slack app manifest), each with Copy. dx keeps them nowhere
 * else: once dismissed or the page closes, they are gone.
 */
export default function DxCredentialsCard({
  shown,
  onDone,
}: {
  readonly shown: ShownCredentials;
  readonly onDone: () => void;
}) {
  return (
    <div className="plugin-ui-row">
      <section
        className="plugin-prompt-card dx-credentials-card"
        aria-label={`Shown only to you: ${shown.title}`}
      >
        <KeyRound aria-hidden="true" />
        <div className="plugin-prompt-copy">
          <span className="plugin-prompt-source">dx · {shown.scope}</span>
          <strong>{shown.title}</strong>
          <p className="plugin-prompt-message">
            Shown only to you, only now. Anyone with a URL can call the plugin,
            so share it only where it goes. The agent never sees it.
          </p>
          <ul className="dx-credentials">
            {shown.items.map((item) => (
              <li key={item.label}>
                <span className="dx-change-label">{item.label}</span>
                <CommandBlock
                  command={item.value}
                  label={`${item.label} URL`}
                />
              </li>
            ))}
            {shown.template === undefined ? null : (
              <li>
                <span className="dx-change-label">With the URLs in place</span>
                <CommandBlock
                  className="dx-credentials-template"
                  command={shown.template}
                  label="Text with the URLs"
                />
              </li>
            )}
          </ul>
          <div className="plugin-prompt-actions">
            <Button size="sm" onClick={onDone}>
              Done
            </Button>
          </div>
        </div>
      </section>
    </div>
  );
}
