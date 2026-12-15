// Συγχρονισμός Google Calendar → πελάτης. Όταν ο θεραπευτής μετακινεί ή σβήνει
// ένα ραντεβού του site απευθείας στο Google Calendar, ο ασθενής ενημερώνεται
// και οι υπενθυμίσεις του ακολουθούν, όπως ακριβώς από το /admin.
//
// Η Google ειδοποιεί το /api/google/webhook ότι «κάτι άλλαξε» (χωρίς λεπτομέρειες).
// Συγκρίνουμε τότε τα ραντεβού με την ώρα που ξέρει ο ασθενής: ο πίνακας
// prevent_booking_state κρατά ΜΟΝΟ id + ώρα, κανένα στοιχείο ασθενή.
// Server-side μόνο.

import { randomBytes, randomUUID } from "node:crypto";
import { getPool } from "@/lib/db";
import { getGoogleConnection } from "@/lib/google-auth";
import {
  getBookingEvent,
  getCalendarId,
  listBookingEventsBetween,
  listBookingEventsUpdatedSince,
  patchBookingEventProps,
  startWatchChannel,
  stopWatchChannel,
} from "@/lib/google-calendar";
import { cancelUrl } from "@/lib/booking-token";
import {
  cancelScheduledEmails,
  scheduleReminderEmails,
  sendCancellationEmails,
  sendPatientNotInformedEmail,
  sendRescheduledEmail,
} from "@/lib/email";
import { SITE_URL } from "@/lib/site";

const DAY_MS = 86_400_000;
// Πόσο πίσω κοιτάμε για αλλαγές: καλύπτει και χαμένες ειδοποιήσεις ή cron.
const LOOKBACK_MS = 3 * DAY_MS;
// Το κανάλι της Google ζει 7 μέρες· το καθημερινό cron το ανανεώνει έγκαιρα.
const RENEW_BEFORE_MS = 3 * DAY_MS;
// Μια αλλαγή ανακοινώνεται αφού «ηρεμήσει»: ο θεραπευτής συχνά σέρνει το
// ραντεβού δύο-τρεις φορές, και τα routes του site γράφουν την κατάσταση
// αμέσως ΜΕΤΑ την αλλαγή στη Google.
const SETTLED_AFTER_MS = 15_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let tablesReady = null;

async function db() {
  const pool = getPool();
  if (!pool) throw new Error("Λείπει το DATABASE_URL");
  tablesReady ??= pool
    .query(
      `CREATE TABLE IF NOT EXISTS prevent_booking_state (
         event_id text PRIMARY KEY,
         start_at timestamptz NOT NULL,
         cancelled boolean NOT NULL DEFAULT false,
         updated_at timestamptz NOT NULL DEFAULT now()
       );
       CREATE TABLE IF NOT EXISTS prevent_google_watch (
         id smallint PRIMARY KEY,
         channel_id text NOT NULL,
         resource_id text NOT NULL,
         token text NOT NULL,
         account text NOT NULL,
         expires_at timestamptz NOT NULL
       )`
    )
    .catch((err) => {
      tablesReady = null;
      throw err;
    });
  await tablesReady;
  return pool;
}

/* ------------------------- Τι ξέρει ο ασθενής ------------------------- */

// Δεν πετάει σφάλμα: μια αποτυχία εδώ δεν πρέπει να χαλάσει την κράτηση. Αλλά
// επιμένει: αν η κατάσταση δεν γραφτεί, η αλλαγή θα ανακοινωθεί δεύτερη φορά.
async function writeState(eventId, start, cancelled) {
  for (let attempt = 1; ; attempt++) {
    try {
      const pool = await db();
      await pool.query(
        `INSERT INTO prevent_booking_state (event_id, start_at, cancelled) VALUES ($1, $2, $3)
         ON CONFLICT (event_id) DO UPDATE
           SET start_at = EXCLUDED.start_at, cancelled = EXCLUDED.cancelled, updated_at = now()`,
        [eventId, start.toISOString(), cancelled]
      );
      return;
    } catch (err) {
      if (attempt >= 3) {
        console.error("[calendar-sync] state", eventId, err);
        return;
      }
      await sleep(300);
    }
  }
}

/** Το site μόλις όρισε (ή άλλαξε) την ώρα και ενημερώνει το ίδιο τον ασθενή. */
export const recordBookingState = (eventId, start) => writeState(eventId, start, false);

/** Το site μόλις ακύρωσε το ραντεβού και ενημερώνει το ίδιο τον ασθενή. */
export const recordBookingCancelled = (eventId, start) => writeState(eventId, start, true);

/* ------------------------ Ενημέρωση του ασθενή ------------------------ */

function patientOf(event) {
  const props = event.extendedProperties?.private || {};
  return {
    name: props.patientName || "",
    email: props.patientEmail || "",
    phone: props.patientPhone || "",
    locale: props.patientLocale || "el",
  };
}

function scheduledIds(event) {
  const props = event.extendedProperties?.private || {};
  return {
    reminder24EmailId: props.reminder24EmailId || "",
    reminder2EmailId: props.reminder2EmailId || "",
    reviewEmailId: props.reviewEmailId || "",
  };
}

async function saveReminderIds(eventId, ids) {
  try {
    return await patchBookingEventProps(eventId, ids);
  } catch {
    await sleep(1000);
    return patchBookingEventProps(eventId, ids);
  }
}

/**
 * Προγραμματίζει τις υπενθυμίσεις και αποθηκεύει τα ids τους στο event. Αν στο
 * μεταξύ το ραντεβού άλλαξε ή ακυρώθηκε, ή αν τα ids δεν αποθηκευτούν, οι
 * υπενθυμίσεις ακυρώνονται: καλύτερα καμία παρά μία που κανείς δεν μπορεί να
 * σταματήσει. (Όσες λείψουν τις συμπληρώνει το cron.)
 */
export async function scheduleReminders(eventId, info, existing) {
  const ids = await scheduleReminderEmails({ ...info, existing });
  if (!Object.keys(ids).length) return false;
  const isCurrent = (event) =>
    event.status !== "cancelled" &&
    new Date(event.start?.dateTime || 0).getTime() === new Date(info.startISO).getTime();
  try {
    if (
      isCurrent(await getBookingEvent(eventId)) &&
      isCurrent(await saveReminderIds(eventId, ids))
    ) {
      return true;
    }
  } catch (err) {
    console.error("[calendar-sync] reminder ids", eventId, err);
  }
  await cancelScheduledEmails(Object.values(ids));
  return false;
}

/**
 * Η ώρα άλλαξε: email «Νέα ώρα» στον ασθενή, οι παλιές υπενθυμίσεις
 * ακυρώνονται και μπαίνουν νέες. Το `event` έχει ακόμα τα ids των παλιών.
 */
export async function notifyRescheduled(event, start) {
  const patient = patientOf(event);
  const info = { ...patient, startISO: start.toISOString(), cancelLink: cancelUrl(event.id) };
  // Μετακίνηση στο παρελθόν = τακτοποίηση ημερολογίου, όχι νέο ραντεβού.
  const upcoming = Boolean(patient.email) && start.getTime() > Date.now();

  const announce = async () => {
    if (!upcoming) return;
    if (!(await sendRescheduledEmail(info))) await sendPatientNotInformedEmail(info);
  };
  const moveReminders = async () => {
    const old = scheduledIds(event);
    await cancelScheduledEmails(Object.values(old));
    if (Object.values(old).some(Boolean)) {
      await saveReminderIds(event.id, {
        reminder24EmailId: "",
        reminder2EmailId: "",
        reviewEmailId: "",
      }).catch((err) => console.error("[reschedule] clear ids", event.id, err));
    }
    if (upcoming) await scheduleReminders(event.id, info);
  };
  await Promise.all([
    announce().catch((err) => console.error("[reschedule email]", err)),
    moveReminders().catch((err) => console.error("[reschedule reminders]", err)),
  ]);
}

async function notifyDeleted(event, start) {
  const patient = patientOf(event);
  const info = { ...patient, startISO: start.toISOString() };
  const announce = async () => {
    if (!patient.email || start.getTime() <= Date.now()) return;
    // Το έσβησε ο ίδιος ο θεραπευτής — δεν χρειάζεται δικό του email.
    const sent = await sendCancellationEmails({ ...info, notifyOwner: false });
    if (!sent) await sendPatientNotInformedEmail({ ...info, cancelled: true });
  };
  await Promise.all([announce(), cancelScheduledEmails(Object.values(scheduledIds(event)))]);
}

/* ---------------------------- Συγχρονισμός ---------------------------- */

// Διαφέρει το event από αυτό που ξέρει ο ασθενής; Ολοήμερο event δεν έχει ώρα
// για να ανακοινωθεί. (row.cancelled με ενεργό event = επαναφορά από τον κάδο.)
function differs(event, row) {
  if (event.status === "cancelled") return !row.cancelled;
  if (!event.start?.dateTime) return false;
  return row.cancelled || row.start_at.getTime() !== new Date(event.start.dateTime).getTime();
}

/**
 * Εντοπίζει ραντεβού που άλλαξαν στο Google Calendar και ενημερώνει τους
 * ασθενείς. Ασφαλές σε παράλληλες εκτελέσεις: κάθε αλλαγή «κατοχυρώνεται» με
 * ένα UPDATE υπό συνθήκη, οπότε στέλνεται μία φορά.
 *
 * Μετράνε μόνο ραντεβού που έχει καταγράψει το ίδιο το site: ένα αντίγραφο που
 * έφτιαξε ο θεραπευτής κουβαλά τα στοιχεία του ασθενή αλλά δεν είναι κράτησή του.
 * `pending` = αλλαγές που δεν έχουν ηρεμήσει ακόμα, ή που απέτυχε ο έλεγχός τους.
 */
export async function syncCalendarChanges() {
  const result = { moved: 0, cancelled: 0, pending: 0 };
  const events = (
    await listBookingEventsUpdatedSince(new Date(Date.now() - LOOKBACK_MS))
  ).filter((e) => !e.recurringEventId);
  if (!events.length) return result;

  const pool = await db();
  const { rows } = await pool.query(
    "SELECT event_id, start_at, cancelled FROM prevent_booking_state WHERE event_id = ANY($1)",
    [events.map((e) => e.id)]
  );
  const known = new Map(rows.map((r) => [r.event_id, r]));

  for (const listed of events) {
    const row = known.get(listed.id);
    if (!row || !differs(listed, row)) continue;
    try {
      // Η λίστα μπορεί να έχει ήδη παλιώσει: αποφασίζουμε με φρέσκο αντίγραφο.
      const event = await getBookingEvent(listed.id).catch((err) => {
        if (err?.status === 404 || err?.status === 410) return { ...listed, status: "cancelled" };
        throw err;
      });
      if (!differs(event, row)) continue;
      if (Date.now() - new Date(event.updated).getTime() < SETTLED_AFTER_MS) {
        result.pending++;
        continue;
      }

      const cancelled = event.status === "cancelled";
      const start = cancelled ? row.start_at : new Date(event.start.dateTime);
      const claim = await pool.query(
        `UPDATE prevent_booking_state SET start_at = $2, cancelled = $3, updated_at = now()
         WHERE event_id = $1 AND start_at = $4 AND cancelled = $5`,
        [event.id, start.toISOString(), cancelled, row.start_at.toISOString(), row.cancelled]
      );
      if (!claim.rowCount) continue;

      if (cancelled) {
        result.cancelled++;
        await notifyDeleted(event, start);
      } else if (row.start_at.getTime() > Date.now() || start.getTime() > Date.now()) {
        result.moved++;
        await notifyRescheduled(event, start);
      }
    } catch (err) {
      // Ασφαλές και μετά την κατοχύρωση: ο επόμενος γύρος δεν θα βρει διαφορά.
      result.pending++;
      console.error("[calendar-sync]", listed.id, err);
    }
  }
  return result;
}

/**
 * Συγχρονισμός μετά από ειδοποίηση: περιμένει να ηρεμήσουν οι αλλαγές και
 * ξαναπερνά όσο κάποιο ραντεβού μετακινείται ακόμα (ό,τι μείνει, το cron).
 */
export async function syncWhenSettled() {
  for (let round = 0; round < 6; round++) {
    await sleep(SETTLED_AFTER_MS + 3000);
    try {
      const { pending } = await syncCalendarChanges();
      if (!pending) return;
    } catch (err) {
      console.error("[calendar-sync] γύρος", round, err);
    }
  }
}

/**
 * Συμπληρώνει υπενθυμίσεις που λείπουν: ραντεβού που μεταφέρθηκαν πέρα από τις
 * 30 ημέρες του Resend, ή αποστολές που είχαν αποτύχει.
 */
export async function fillMissingReminders() {
  const now = Date.now();
  const events = (await listBookingEventsBetween(new Date(now), new Date(now + 31 * DAY_MS))).filter(
    (e) =>
      !e.recurringEventId &&
      e.start?.dateTime &&
      patientOf(e).email &&
      // Πρόσφατα αλλαγμένο: ίσως οι υπενθυμίσεις του προγραμματίζονται τώρα.
      now - new Date(e.updated).getTime() > 10 * 60_000
  );
  if (!events.length) return 0;

  const pool = await db();
  const { rows } = await pool.query(
    "SELECT event_id FROM prevent_booking_state WHERE event_id = ANY($1) AND NOT cancelled",
    [events.map((e) => e.id)]
  );
  const known = new Set(rows.map((r) => r.event_id));

  let filled = 0;
  for (const event of events) {
    if (!known.has(event.id)) continue;
    try {
      const info = { ...patientOf(event), startISO: new Date(event.start.dateTime).toISOString() };
      if (await scheduleReminders(event.id, info, scheduledIds(event))) filled++;
    } catch (err) {
      console.error("[calendar-sync] reminders", event.id, err);
    }
  }
  return filled;
}

/* ------------------------- Κανάλι ειδοποιήσεων ------------------------- */

/**
 * Φροντίζει να υπάρχει ενεργό κανάλι ειδοποιήσεων για το συνδεδεμένο ημερολόγιο.
 * Μόνο στο production: τα preview μοιράζονται βάση και ημερολόγιο με αυτό.
 */
export async function ensureWatchChannel() {
  if (process.env.VERCEL_ENV !== "production") return null;
  const conn = await getGoogleConnection();
  if (!conn) return null;

  const pool = await db();
  const account = `${conn.email || conn.source}/${getCalendarId()}`;
  const { rows } = await pool.query("SELECT * FROM prevent_google_watch WHERE id = 1");
  const current = rows[0];
  if (current?.account === account && current.expires_at.getTime() > Date.now() + RENEW_BEFORE_MS) {
    return { renewed: false, expiresAt: current.expires_at };
  }

  const channelId = randomUUID();
  const token = randomBytes(32).toString("hex");
  const channel = await startWatchChannel({
    channelId,
    token,
    address: `${SITE_URL}/api/google/webhook`,
  });
  const expiresAt = new Date(Number(channel.expiration));
  await pool.query(
    `INSERT INTO prevent_google_watch (id, channel_id, resource_id, token, account, expires_at)
     VALUES (1, $1, $2, $3, $4, $5)
     ON CONFLICT (id) DO UPDATE SET
       channel_id = EXCLUDED.channel_id, resource_id = EXCLUDED.resource_id,
       token = EXCLUDED.token, account = EXCLUDED.account, expires_at = EXCLUDED.expires_at`,
    [channelId, channel.resourceId, token, account, expiresAt.toISOString()]
  );
  // Best-effort: αν ανήκε σε άλλον λογαριασμό δεν σταματά, αλλά λήγει μόνο του
  // και στο μεταξύ το webhook το απορρίπτει (άλλο token).
  if (current) {
    await stopWatchChannel(current.channel_id, current.resource_id).catch((err) =>
      console.warn("[calendar-sync] stop channel:", err.message)
    );
  }
  return { renewed: true, expiresAt };
}

/** Έλεγχος ότι η ειδοποίηση προέρχεται από το δικό μας κανάλι. */
export async function isKnownChannel(channelId, token) {
  if (!channelId || !token) return false;
  const pool = await db();
  const { rowCount } = await pool.query(
    "SELECT 1 FROM prevent_google_watch WHERE channel_id = $1 AND token = $2",
    [channelId, token]
  );
  return rowCount > 0;
}
