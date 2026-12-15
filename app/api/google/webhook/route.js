// Ειδοποιήσεις του Google Calendar ότι κάτι άλλαξε στο ημερολόγιο (push channel,
// βλ. lib/calendar-sync.js). Η Google στέλνει μόνο headers, χωρίς περιεχόμενο.

import { after } from "next/server";
import { isKnownChannel, syncWhenSettled } from "@/lib/calendar-sync";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function POST(request) {
  try {
    const known = await isKnownChannel(
      request.headers.get("x-goog-channel-id"),
      request.headers.get("x-goog-channel-token")
    );
    if (!known) return new Response(null, { status: 401 });

    // «sync» = απλή επιβεβαίωση ότι άνοιξε το κανάλι.
    if (request.headers.get("x-goog-resource-state") !== "sync") {
      after(syncWhenSettled);
    }
    return new Response(null, { status: 204 });
  } catch (err) {
    // 5xx: η Google ξαναδοκιμάζει.
    console.error("[google/webhook]", err);
    return new Response(null, { status: 503 });
  }
}
