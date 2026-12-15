// Μετάθεση ραντεβού από τον θεραπευτή σε νέα ημέρα/ώρα:
// - ελέγχεται ότι το νέο slot είναι έγκυρο και ελεύθερο
// - ενημερώνεται το event (ο ασθενής παίρνει και το Google update)
// - οι παλιές προγραμματισμένες υπενθυμίσεις ακυρώνονται και μπαίνουν νέες
// - ο ασθενής ενημερώνεται με email για τη νέα ώρα (με νέο link ακύρωσης)

import { after } from "next/server";
import { z } from "zod";
import { isAuthorized } from "@/lib/admin-auth";
import { assertSlotAvailable } from "@/lib/booking";
import { getBookingEvent, updateBookingEventTime } from "@/lib/google-calendar";
import { notifyRescheduled, recordBookingState } from "@/lib/calendar-sync";

export const dynamic = "force-dynamic";

const schema = z.object({
  id: z.string().min(1),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  time: z.string().regex(/^\d{2}:\d{2}$/),
});

export async function POST(request) {
  if (!isAuthorized(request)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }

  try {
    const data = schema.parse(await request.json().catch(() => ({})));

    let event;
    try {
      event = await getBookingEvent(data.id);
    } catch (err) {
      if (err?.status === 404 || err?.status === 410) {
        return Response.json({ error: "gone" }, { status: 410 });
      }
      throw err;
    }
    if (event.status === "cancelled") {
      return Response.json({ error: "gone" }, { status: 410 });
    }

    const { start, end, config } = await assertSlotAvailable(data.date, data.time);

    const moved = await updateBookingEventTime(event.id, {
      start,
      end,
      timeZone: config.timeZone,
    });

    // Το ραντεβού έχει ήδη μετακινηθεί: από εδώ και κάτω τίποτα δεν επιτρέπεται
    // να αποτύχει την απάντηση ή να εμποδίσει την ενημέρωση του ασθενή.
    await recordBookingState(event.id, start);
    after(() => notifyRescheduled(moved, start));

    return Response.json({ success: true });
  } catch (err) {
    if (err?.issues) {
      return Response.json({ error: "validation" }, { status: 400 });
    }
    if (err?.code === "invalid_slot") {
      return Response.json({ error: "invalid_slot" }, { status: 400 });
    }
    if (err?.code === "slot_taken") {
      return Response.json({ error: "slot_taken" }, { status: 409 });
    }
    console.error("[admin/appointments/reschedule]", err);
    return Response.json({ error: "server" }, { status: 500 });
  }
}
