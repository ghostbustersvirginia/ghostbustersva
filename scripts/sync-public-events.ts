/**
 * One pass of the public copy sync (PRD 023, R5.8): sets up the public
 * calendar after events are already marked, and reaches past events outside
 * the sync's window. Dry run by default.
 *
 *   npm run sync:public-events                      plan the sync's own window
 *   npm run sync:public-events -- --apply           write it
 *   npm run sync:public-events -- --from 2026-01-01 --to 2027-12-31 --apply
 *
 * --reconcile also checks copies whose event is outside the window.
 */
import { syncPublicEvents } from "../src/lib/member-calendar/server/public-copy-service";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
function dateArg(name: string): Date | undefined {
  const at = args.indexOf(`--${name}`);
  if (at < 0) return undefined;
  const value = args[at + 1];
  const date = new Date(value ?? "");
  if (!value || Number.isNaN(date.getTime())) {
    console.error(`--${name} needs a date, such as 2027-01-31.`);
    process.exit(1);
  }
  return date;
}

const apply = flag("apply");
if (!process.env.GBVA_PUBLIC_EVENTS_CALENDAR_ID) {
  console.log("GBVA_PUBLIC_EVENTS_CALENDAR_ID isn't set: only colours would be checked.");
}
const result = await syncPublicEvents({
  source: "backfill",
  from: dateArg("from"),
  to: dateArg("to"),
  reconcile: flag("reconcile"),
  dryRun: !apply,
});
for (const line of result.lines) console.log(`  ${apply ? "" : "would "}${line}`);
console.log(
  `\n${apply ? "Wrote" : "Would write"} ${result.writes}` +
    (result.failed ? `; ${result.failed} failed (see above)` : "") +
    (apply ? "." : ". Run with --apply to write."),
);
process.exit(result.failed > 0 ? 1 : 0);
