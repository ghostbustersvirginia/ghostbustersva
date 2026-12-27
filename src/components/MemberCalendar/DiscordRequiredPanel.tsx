import { FaDiscord } from "react-icons/fa6";
import { discordLinkUrl } from "./api";

interface Props {
  /** A notice from a link attempt that didn't finish, if any. */
  notice?: { tone: "ok" | "warn" | "error"; text: string } | null;
  onSignOut: () => void;
}

/**
 * A signed-in member without a linked Discord account (PRD 024, R1.1). Every
 * member page shows this instead of its content until they link one, then the
 * link flow brings them back to the same page.
 */
export default function DiscordRequiredPanel({ notice, onSignOut }: Props) {
  return (
    <div className="mc-panel">
      <h2 className="mc-panel__title">Link your Discord account</h2>
      {notice && (
        <p className={`mc-alert mc-alert--${notice.tone}`} role="status">
          {notice.text}
        </p>
      )}
      <p className="mc-panel__text">
        The member area needs your Discord account. It gives you your profile address, and adds you
        to the Discord thread for events you RSVP to.
      </p>
      <p className="mc-panel__actions">
        <a className="mc-btn mc-btn--primary" href={discordLinkUrl()}>
          <FaDiscord aria-hidden="true" /> Link Discord
        </a>
        <button type="button" className="mc-btn mc-btn--ghost" onClick={onSignOut}>
          Sign out
        </button>
      </p>
    </div>
  );
}
