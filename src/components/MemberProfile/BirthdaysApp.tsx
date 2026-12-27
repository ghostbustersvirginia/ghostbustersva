/**
 * The officers' birthday list (PRD 024, R5.3), at /members/birthdays. Officers
 * only: by upcoming birthday with today's at the top, each with the Discord
 * username to mention in a shout-out. Nothing is posted automatically (R5.2).
 */
import { useEffect, useState } from "react";
import {
  formatBirthday,
  profileUrl,
  type BirthdayEntry,
  type BirthdaysResponse,
} from "../../lib/member-calendar/profile";
import { fetchBirthdays } from "../MemberCalendar/api";
import MemberGate, { ErrorPanel, LoadingPanel } from "./MemberGate";

const BIRTHDAYS_CSV = "/api/birthdays.csv";

export default function BirthdaysApp() {
  return (
    <MemberGate intro="The birthday list is for signed-in officers.">
      {({ session, onAuthError }) =>
        session.user.isOrganizer ? (
          <BirthdayList onAuthError={onAuthError} />
        ) : (
          <div className="mc-panel">
            <h2 className="mc-panel__title">Officers only</h2>
            <p className="mc-panel__text">The birthday list is for GBVA officers.</p>
            <p className="mc-panel__actions">
              <a className="mc-btn" href="/members/calendar">
                Member calendar
              </a>
            </p>
          </div>
        )
      }
    </MemberGate>
  );
}

function BirthdayList({ onAuthError }: { onAuthError: (error: unknown) => boolean }) {
  const [data, setData] = useState<BirthdaysResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetchBirthdays()
      .then(setData)
      .catch((e) => {
        if (!onAuthError(e)) setError(e instanceof Error ? e.message : String(e));
      });
  }, [onAuthError]);

  if (error) return <ErrorPanel message={error} />;
  if (!data) return <LoadingPanel />;

  const today = data.birthdays.filter((b) => b.daysAway === 0);
  const upcoming = data.birthdays.filter((b) => b.daysAway > 0);
  return (
    <div className="mc-panel mpr-card">
      <p className="mc-panel__actions">
        <a className="mc-btn" href={BIRTHDAYS_CSV} download>
          Download CSV
        </a>
      </p>
      <h2 className="mpr-birthdays__heading">Today</h2>
      {today.length > 0 ? (
        <BirthdayTable entries={today} today />
      ) : (
        <p className="mc-panel__text">No birthdays today.</p>
      )}
      <h2 className="mpr-birthdays__heading">Coming up</h2>
      {upcoming.length > 0 ? (
        <BirthdayTable entries={upcoming} />
      ) : (
        <p className="mc-panel__text">No other members have added a birthday yet.</p>
      )}
    </div>
  );
}

const dateFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  weekday: "short",
  month: "short",
  day: "numeric",
});

function BirthdayTable({ entries, today = false }: { entries: BirthdayEntry[]; today?: boolean }) {
  return (
    <table className="mpr-birthdays">
      <thead>
        <tr>
          <th scope="col">{today ? "Birthday" : "Next"}</th>
          <th scope="col">Name</th>
          <th scope="col">Discord</th>
          <th scope="col">Turns</th>
        </tr>
      </thead>
      <tbody>
        {entries.map((e) => (
          <tr key={e.slug} className={today ? "mpr-birthdays__today" : undefined}>
            <td>
              {today ? formatBirthday(e) : dateFormat.format(new Date(`${e.date}T00:00:00Z`))}
            </td>
            <td>
              <a href={profileUrl(e.slug)}>{e.name}</a>
            </td>
            <td>{e.discordUsername ? `@${e.discordUsername}` : "—"}</td>
            <td>{e.age ?? "—"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
