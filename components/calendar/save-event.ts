"use client";

import { toast } from "@/stores/toast-store";
import { descriptionWithNote, isHtmlDescription, plainDescriptionFields } from "@/lib/calendar-description";
import { locationsWithName } from "@/lib/calendar-event-normalization";
import { parseISO } from "date-fns";
import type { CalendarEvent, CalendarLink } from "@/lib/jmap/types";
import { buildAllDayDuration, getEventEndDate, getEventStartDate } from "@/lib/calendar-utils";
import { compareWall, wallFields, zoneFieldsToDisplay } from "@/lib/event-time-zone";
import { sameRecurrenceRules } from "@/lib/recurrence-rule";
import { hasGuestsWithoutOrganizer, participantFieldsToSave } from "@/lib/calendar-participants";
import { attendeeChanges, changesWhen, type EditorAttendee } from "@/lib/recurrence-series-changes";
import { eventLengthMs } from "@/lib/calendar-event-length";
import { generateUUID } from "@/lib/uuid";
import { confirmInvitationRecipients } from "@/lib/outgoing/external-recipients";
import { calendarFormHooks, type CalendarEventFormSavePatch } from "@/lib/plugin-hooks";
import { attachmentLink, linksWithAttachmentChanges } from "@/lib/calendar-attachments";
import { selectedRecurrenceRule } from "@/components/calendar/recurrence-field";
import { descriptionWithPluginText, MAX_DESCRIPTION } from "@/components/calendar/plugin-event-actions";
import { surfaceText } from "@/lib/plugin-sandbox/surface-data";
import type { EventDraft } from "@/components/calendar/event-modal";
import { formEnd, formStart, savedStatusFields, timedFormDuration } from "@/lib/calendar-event-form-values";
import { buildAlertsPatch } from "@/lib/calendar-event-form-alerts";
import { blankContactKeywords } from "@/lib/contacts/keywords";
import { shiftWallClock } from "@/lib/calendar-event-time";

function virtualLocations(uri: string): CalendarEvent["virtualLocations"] {
  return {
    vl1: { "@type": "VirtualLocation", name: null, description: null, uri, features: null },
  };
}

function eventTiming(form: EventDraft) {
  const { event } = form.props;
  const { defaultEventLength } = form.display;
  const { timeZone, startDate, startTime, endDate, endTime, allDay } = form.when;
  const { initialForm } = form.discard;

  const startStr = formStart(startDate, startTime, allDay);

  const start = allDay ? parseISO(startStr) : new Date(startStr);
  let duration: string;
  // The last day of an all-day event, the end of a timed one.
  let end: Date;
  let timedWhen: { start: Date; end: Date } | undefined;

  if (allDay) {
    let inclusiveEnd = new Date(`${endDate}T00:00:00`);
    if (inclusiveEnd < start) {
      inclusiveEnd = new Date(start);
    }
    duration = buildAllDayDuration(start, inclusiveEnd);
    end = inclusiveEnd;
  } else {
    // Clock fields, not Dates: see wallFields.
    const startWall = wallFields(startDate, startTime);
    let endWall = wallFields(endDate, endTime);
    // An end at or before the start becomes the default length - but an
    // event that lasts no time (a deadline, a reminder) keeps doing so.
    const lastedNoTime = !!event && !event.showWithoutTime
      && getEventEndDate(event).getTime() === getEventStartDate(event).getTime();
    const order = compareWall(endWall, startWall);
    if (order < 0 || (order === 0 && !lastedNoTime)) {
      endWall = shiftWallClock(startWall, 0, eventLengthMs(defaultEventLength) / 1000);
    }
    // Exact time in the event's zone, not the browser's; for a series the time on its clock.
    const { series } = form.discard;
    const forSeries = !!selectedRecurrenceRule(form.repeat.recurrence, form.repeat.customRule)
      && !(series.repeats && series.scope === "this");
    const original = forSeries && !series.repeats ? undefined : event?.duration;
    duration = timedFormDuration(startWall, endWall, timeZone, original, forSeries);
    // The fields are the wall clock in the form's zone: the event's own, so
    // an edit keeps it, or the one the user picked.
    end = zoneFieldsToDisplay(endWall, timeZone);
    timedWhen = { start: zoneFieldsToDisplay(startWall, timeZone), end };
  }

  // The editor state below is in display dates, as the rest of the calendar.
  const when = {
    allDay,
    start: allDay ? start : timedWhen!.start,
    end: allDay ? end : timedWhen!.end,
  };
  const timeZoneChanged = !!event && !allDay && timeZone !== initialForm.timeZone;
  return { startStr, duration, when, timeZoneChanged };
}

/** The fields that save `description`, the text in the form. */
function descriptionFields(form: EventDraft, description: string): Partial<CalendarEvent> {
  const { event } = form.props;
  const { seed } = form.display;
  const text = description.trim();
  // An HTML description the user did not touch stays as it was, and text under
  // it (from a plugin, or a paragraph typed there) is added to the HTML. One
  // they edited otherwise is saved as the plain text it now is.
  if (seed && isHtmlDescription(seed)) {
    const own = form.when.eventDescription.trim();
    // A copy keeps the formatted description it was made from.
    const type = event ? {} : { descriptionContentType: seed.descriptionContentType };
    if (text === own) return event ? {} : { description: seed.description, ...type };
    if (own && text.startsWith(`${own}\n\n`)) {
      return { ...descriptionWithNote(seed, null, text.slice(own.length).trim()), ...type };
    }
  }
  // The empty string is how a description gets cleared. Where there was none it
  // is a change to the meeting, which Stalwart mails to every guest, and a new
  // event gets a `DESCRIPTION:` with nothing after it, which invitation e-mails
  // render as a "Description" heading over blank space.
  return text || event?.description ? plainDescriptionFields(event, text) : {};
}

/** The fields that save `location`, the text in the form. */
function locationFields(form: EventDraft, location: string): Partial<CalendarEvent> {
  const { event } = form.props;
  if (location.trim()) return { locations: locationsWithName(location.trim(), form.display.seed?.locations) };
  return event?.locations && Object.keys(event.locations).length > 0 ? { locations: null } : {};
}

function eventDetails(form: EventDraft, { startStr, duration }: ReturnType<typeof eventTiming>) {
  const { event } = form.props;
  const { userIsOrganizer } = form.permissions;
  const {
    title, description, location, virtualLocation, timeZone, allDay, freeBusyStatus,
    privacy, status, color, keywordsStr, categoryDraft,
  } = form.when;
  const { calendarId, privacyEditable } = form.calendar;
  const { knownCategories } = form.categories;
  const { initialForm, series } = form.discard;

  const trimmedTitle = title.trim();

  const data: Partial<CalendarEvent> = {
    title: trimmedTitle,
    start: startStr,
    duration,
    timeZone: allDay ? null : timeZone,
    // Stalwart 1.4 takes a `false` where there was none for a change, on a meeting
    // made with 1.3, and mails every guest. A series is compared on its way out.
    ...(allDay || !event || event.showWithoutTime || series.repeats ? { showWithoutTime: allDay } : {}),
    calendarIds: { [calendarId]: true },
    ...savedStatusFields(event, {
      freeBusyStatus,
      privacy: privacyEditable ? privacy : undefined,
      status: userIsOrganizer ? status : undefined,
    }),
  };
  // Sent only when it changed; null goes back to the calendar's colour.
  if (event ? color !== (event.color || null) : !!color) data.color = color;
  // The categories too, so a save leaves alone what other clients set (#1820).
  // Blank ones (iOS) stay; a typed one that matches a known category takes
  // its spelling.
  const keywords: Record<string, boolean> = blankContactKeywords(event?.keywords ?? undefined);
  for (const name of keywordsStr.split(",").map((k) => k.trim()).filter(Boolean)) keywords[name] = true;
  for (const name of categoryDraft.split(",").map((k) => k.trim()).filter(Boolean)) {
    keywords[knownCategories.find((k) => k.toLowerCase() === name.toLowerCase()) ?? name] = true;
  }
  const hasKeywords = Object.keys(keywords).length > 0;
  if (event ? keywordsStr !== initialForm.keywordsStr || !!categoryDraft.trim() : hasKeywords) {
    data.keywords = hasKeywords ? keywords : null;
  }

  Object.assign(data, descriptionFields(form, description));

  if (!event) {
    data.uid = generateUUID();
  }

  Object.assign(data, locationFields(form, location));

  if (virtualLocation.trim()) {
    data.virtualLocations = virtualLocations(virtualLocation.trim());
  } else if (event && event.virtualLocations && Object.keys(event.virtualLocations).length > 0) {
    data.virtualLocations = null;
  }
  return data;
}

function applyRecurrenceAndAlerts(form: EventDraft, data: Partial<CalendarEvent>) {
  const { event, calendars } = form.props;
  const { calendarId } = form.calendar;
  const { recurrence, customRule, initialRecurrenceRef } = form.repeat;
  const { useDefaultAlerts, preservedAlerts, alertRows, defaultAlerts } = form.alerts;

  const rule = selectedRecurrenceRule(recurrence, customRule);
  if (rule) {
    data.recurrenceRules = [rule];
  } else if (event && event.recurrenceRules?.length) {
    data.recurrenceRules = null;
    if (event.recurrenceOverrides) data.recurrenceOverrides = null;
    if (event.excludedRecurrenceRules) data.excludedRecurrenceRules = null;
  }

  if (useDefaultAlerts) {
    data.useDefaultAlerts = true;
    // Stalwart copies the calendar's defaults into a new event itself
    // (sending alerts too would double them), but setting the flag on an
    // update keeps whatever alerts the event had, so updates carry them.
    if (event) data.alerts = defaultAlerts ? structuredClone(defaultAlerts) : null;
  } else {
    const defaultAlertIds = calendars
      .filter((c) => c.id === calendarId || event?.calendarIds?.[c.id])
      .flatMap((c) => [...Object.keys(c.defaultAlertsWithTime ?? {}), ...Object.keys(c.defaultAlertsWithoutTime ?? {})]);
    Object.assign(data, buildAlertsPatch(event, alertRows, preservedAlerts, defaultAlertIds));
  }

  // A rule the user did not touch is no change, however the server spells it.
  const initial = initialRecurrenceRef.current;
  return !!event && (recurrence !== initial.recurrence || customRule !== initial.customRule)
    && !sameRecurrenceRules(event.recurrenceRules, data.recurrenceRules === undefined ? event.recurrenceRules : data.recurrenceRules);
}

/** Resolves with the form fields plugins filled in, as they now are. */
async function applyFormPlugins(
  form: EventDraft, data: Partial<CalendarEvent>, startStr: string, effectiveAttendees: EditorAttendee[],
): Promise<{ virtualLocation?: string; location?: string; description?: string }> {
  const { event } = form.props;
  const { title, description, location, virtualLocation, endDate, endTime, allDay } = form.when;
  const { calendarId } = form.calendar;

  const pluginPatch = await calendarFormHooks.onCalendarEventFormSave.transform<
    CalendarEventFormSavePatch
  >(
    {},
    {
      title: title.trim(),
      description: description.trim(),
      start: startStr,
      end: formEnd(endDate, endTime, allDay),
      isAllDay: allDay,
      location,
      virtualLocation,
      calendarId,
      uid: data.uid ?? event?.uid,
      attendees: effectiveAttendees.map((a) => a.email),
    },
  );
  const filled: Awaited<ReturnType<typeof applyFormPlugins>> = {};
  if (typeof pluginPatch?.location === "string") {
    filled.location = surfaceText(pluginPatch.location, 500) ?? "";
    delete data.locations;
    Object.assign(data, locationFields(form, filled.location));
  }
  const described = descriptionWithPluginText(description, pluginPatch?.appendDescription);
  if (described !== null) {
    filled.description = described;
    Object.assign(data, descriptionFields(form, described));
  }
  if (pluginPatch && typeof pluginPatch.virtualLocation === "string") {
    if (pluginPatch.virtualLocation.trim()) {
      data.virtualLocations = virtualLocations(pluginPatch.virtualLocation.trim());
    } else if (event) {
      data.virtualLocations = null;
    } else {
      delete data.virtualLocations;
    }
    filled.virtualLocation = pluginPatch.virtualLocation.trim();
  }
  return filled;
}

async function applyAttachments(form: EventDraft, data: Partial<CalendarEvent>) {
  const { event } = form.props;
  const { t } = form.display;
  const { removedAttachments, pendingAttachments, attachTarget } = form.files;

  if (pendingAttachments.length > 0 || removedAttachments.length > 0) {
    let added: CalendarLink[] = [];
    if (pendingAttachments.length > 0) {
      try {
        if (!attachTarget) throw new Error("Not connected");
        added = await Promise.all(pendingAttachments.map(async ({ file }) => attachmentLink(
          await attachTarget.client.uploadBlob(file, { accountId: attachTarget.accountId, noHold: true }),
          file.name,
        )));
      } catch {
        toast.error(t("attachments.upload_failed"));
        return false;
      }
    }
    const links = linksWithAttachmentChanges(event?.links, removedAttachments, added);
    if (links !== undefined) data.links = links;
  }
  return true;
}

export async function saveEvent(form: EventDraft) {
  const { event, onSave, currentUserEmails } = form.props;
  const { t } = form.display;
  const { userIsOrganizer, resolveContactName } = form.permissions;
  const { title, description, setDescription, location, setLocation, virtualLocation, setVirtualLocation } = form.when;
  const { series, closeSaved } = form.discard;
  const {
    isSaving, setIsSaving, savingRef, initialAttendees, attendees, sendInvitations, organizerOnBehalf,
    participantInputRef,
  } = form.guests;

  // No title is fine, as in the quick editor: the screen says "(No title)" (pim-p3-12).
  const trimmedTitle = title.trim();
  if (isSaving || savingRef.current) return;
  if (trimmedTitle.length > 500 || description.trim().length > MAX_DESCRIPTION || location.trim().length > 500) {
    // This guard returned silently, so a rejected save was indistinguishable from a dead
    // button. The fields also enforce their limits via maxLength, so this is a backstop —
    // but if it ever fires, say so.
    toast.error(t("notifications.event_error"));
    return;
  }

  const pendingAttendee = participantInputRef.current?.flush() ?? null;
  const effectiveAttendees = pendingAttendee ? [...attendees, pendingAttendee] : attendees;

  const timing = eventTiming(form);
  const { startStr, when, timeZoneChanged } = timing;
  const data = eventDetails(form, timing);
  const ruleChanged = applyRecurrenceAndAlerts(form, data);

  // An invitation can arrive without an organizer. Saving its existing
  // guests would make the user the organizer, even on a colour change.
  const saveGuests = userIsOrganizer && (!event || !hasGuestsWithoutOrganizer(event)
    || attendeeChanges(initialAttendees, effectiveAttendees).changed);
  if (saveGuests) {
    Object.assign(data, participantFieldsToSave(event, effectiveAttendees, {
      userEmail: currentUserEmails[0],
      userEmails: currentUserEmails,
      organizer: organizerOnBehalf,
      resolveName: resolveContactName,
      rescheduled: !!event && (changesWhen(event, when) || timeZoneChanged || (ruleChanged && !event.recurrenceId)),
    }));
  }

  // Plugin form-save hook: a handler may refresh form-derived values
  // (the meeting link, the location, text under the description) in the
  // same save that sends scheduling messages, so invites carry what plugins
  // set here rather than a stale value from before the save.
  // The handlers can take seconds (a plugin minting a meeting room), so the
  // save counts as in flight from here: a second click or Ctrl+Enter must
  // not start another save, which for a new event would create a second
  // copy (fresh uid) and send its invitations twice.
  savingRef.current = true;
  setIsSaving(true);
  try {
    const filled = await applyFormPlugins(form, data, startStr, effectiveAttendees);
    if (series.repeats && !series.scoped) {
      // What a plugin puts in as it saves is a change like a typed one: the form
      // takes it, and asks which occurrences get it.
      const link = filled.virtualLocation ?? virtualLocation.trim();
      const place = filled.location ?? location.trim();
      const text = filled.description ?? description;
      if (link !== virtualLocation.trim() || place !== location.trim() || text !== description) {
        setVirtualLocation(link);
        setLocation(place);
        setDescription(text);
        return;
      }
      if (!series.seriesWide) {
        closeSaved();
        return;
      }
    }

    const shouldSendScheduling = saveGuests && effectiveAttendees.length > 0 && sendInvitations;
    // Invitations are mail too: newly invited people outside the
    // organisation get the same confirm as a message (Back keeps the
    // editor open, nothing saved).
    if (shouldSendScheduling) {
      const known = new Set(initialAttendees.map((a) => a.email.trim().toLowerCase()));
      const invited = effectiveAttendees.map((a) => a.email).filter((email) => email && !known.has(email.trim().toLowerCase()));
      if (!(await confirmInvitationRecipients(invited))) return;
    }
    if (!await applyAttachments(form, data)) return;
    await onSave(data, shouldSendScheduling, {
      initialAttendees,
      attendees: effectiveAttendees,
      when,
      ruleChanged,
      ...(timeZoneChanged ? { timeZoneChanged } : {}),
      ...(organizerOnBehalf ? { organizer: organizerOnBehalf } : {}),
    }, series.repeats ? series.scope : undefined);
  } finally {
    savingRef.current = false;
    setIsSaving(false);
  }
}
