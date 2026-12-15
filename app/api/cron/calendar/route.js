// Καθημερινό cron (vercel.json): ανανεώνει το κανάλι ειδοποιήσεων της Google,
// πιάνει αλλαγές που τυχόν χάθηκαν και συμπληρώνει υπενθυμίσεις που λείπουν.

import {
  ensureWatchChannel,
  fillMissingReminders,
  syncCalendarChanges,
} from "@/lib/calendar-sync";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function GET(request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  // Με τη σειρά: οι υπενθυμίσεις συμπληρώνονται αφού εφαρμοστούν οι αλλαγές ώρας.
  const steps = { channel: ensureWatchChannel, sync: syncCalendarChanges, reminders: fillMissingReminders };
  const result = {};
  let ok = true;
  for (const [key, step] of Object.entries(steps)) {
    try {
      result[key] = await step();
    } catch (err) {
      ok = false;
      result[key] = "error";
      console.error(`[cron/calendar] ${key}`, err);
    }
  }
  return Response.json(result, { status: ok ? 200 : 500 });
}
