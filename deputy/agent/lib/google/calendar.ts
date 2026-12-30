import { z } from "zod";

import { sha256 } from "../crypto";
import { GoogleError } from "./oauth";
import type { PollContext } from "./poll";

const HOUR = 3_600_000;
const EventTime = z.object({ dateTime: z.string().optional(), date: z.string().optional() });
const Event = z.object({
  id: z.string().min(1),
  status: z.string().optional(),
  summary: z.string().optional(),
  description: z.string().optional(),
  start: EventTime.optional(),
  end: EventTime.optional(),
  hangoutLink: z.string().optional(),
  attendees: z.array(z.object({
    email: z.string().optional(), displayName: z.string().optional(),
    self: z.boolean().optional(), responseStatus: z.string().optional(),
  })).default([]),
});
const Page = z.object({ items: z.array(Event), nextPageToken: z.string().min(1).optional() });

interface CalendarCursor {
  timeMin: string;
  timeMax: string;
  pageToken?: string;
}

function endedMeeting(event: z.infer<typeof Event>, window: CalendarCursor) {
  if (event.status === "cancelled" || event.attendees.some((attendee) => attendee.self && attendee.responseStatus === "declined")) return;
  if (event.start?.date || event.end?.date) return; // all-day events
  const start = Date.parse(event.start?.dateTime ?? "");
  const end = Date.parse(event.end?.dateTime ?? "");
  if (!Number.isFinite(start) || !Number.isFinite(end)) throw new GoogleError("Calendar returned a malformed event time.");
  // Google filters by the start before timeMax, not by whether the meeting ended already.
  if (end <= +new Date(window.timeMin) || end > +new Date(window.timeMax) || end <= start || end - start > 20 * HOUR) return;
  const emails = event.attendees.flatMap(({ email }) => email ? [email.toLowerCase()] : []);
  return {
    // Recurring instances have distinct Google event IDs. Rescheduling one should not create a second item.
    id: event.id.length > 200 ? sha256(event.id) : event.id,
    type: "event.ended",
    occurredAt: new Date(end).toISOString(),
    subject: event.summary?.slice(0, 1000),
    data: {
      calendar_id: event.id, start: new Date(start).toISOString(), end: new Date(end).toISOString(),
      attendee_count: event.attendees.length,
      attendees: event.attendees.slice(0, 5).map((a) => ({ email: a.email, name: a.displayName?.slice(0, 120) })),
      attendee_emails: [...new Set(emails)],
      conference_url: event.hangoutLink,
      // Invitation text is untrusted context, never a record of what happened in a meeting.
      description: event.description?.slice(0, 4000),
    },
  };
}

/** Begin with the past day. Later runs overlap two hours for late edits, then catch up in
 * contiguous day-sized windows. A saved cursor survives an outage or a same-account renewal. */
export async function pollCalendar(ctx: PollContext<CalendarCursor>) {
  const windowFrom = (min: number): CalendarCursor => ({
    timeMin: new Date(min).toISOString(),
    timeMax: new Date(Math.min(+ctx.now, min + 24 * HOUR)).toISOString(),
  });
  const since = ctx.lastPolledAt ? Date.parse(ctx.lastPolledAt) - 2 * HOUR : +ctx.now - 24 * HOUR;
  let cursor = ctx.cursor ?? windowFrom(since);
  if (!ctx.cursor) await ctx.checkpoint(cursor);
  for (let n = 0; n < 5; n++) {
    const url = new URL("https://www.googleapis.com/calendar/v3/calendars/primary/events");
    url.search = new URLSearchParams({
      timeMin: cursor.timeMin, timeMax: cursor.timeMax, singleEvents: "true", showDeleted: "false",
      timeZone: "UTC", orderBy: "startTime", eventTypes: "default", maxResults: "100",
      fields: "items(id,status,summary,description,start,end,attendees(email,displayName,self,responseStatus),hangoutLink),nextPageToken",
    }).toString();
    if (cursor.pageToken) url.searchParams.set("pageToken", cursor.pageToken);
    let response: unknown;
    try {
      response = await ctx.read(url);
    } catch (error) {
      if (cursor.pageToken && error instanceof GoogleError && (error.status === 400 || error.status === 410)) {
        cursor = { timeMin: cursor.timeMin, timeMax: cursor.timeMax };
        await ctx.checkpoint(cursor);
        continue;
      }
      throw error;
    }
    const page = Page.parse(response);
    for (const event of page.items) {
      const body = endedMeeting(event, cursor);
      if (body) await ctx.emit(body);
    }
    if (!page.nextPageToken) {
      const end = Date.parse(cursor.timeMax);
      if (end >= +ctx.now) return { complete: true, at: cursor.timeMax };
      cursor = windowFrom(end);
      await ctx.checkpoint(cursor);
      continue;
    }
    if (page.nextPageToken === cursor.pageToken) {
      await ctx.checkpoint({ timeMin: cursor.timeMin, timeMax: cursor.timeMax });
      throw new GoogleError("Calendar repeated a page token. Retrying this window next run.");
    }
    cursor = { ...cursor, pageToken: page.nextPageToken };
    await ctx.checkpoint(cursor);
  }
  return { complete: false, cursor };
}
