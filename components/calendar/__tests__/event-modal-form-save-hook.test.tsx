import { cleanup, render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventModal } from '../event-modal';
import { calendarFormHooks, removeAllPluginHooks, type CalendarEventFormSavePatch } from '@/lib/plugin-hooks';
import type { CalendarEventFormView } from '@/lib/plugin-types';
import type { Calendar, CalendarEvent } from '@/lib/jmap/types';

// The form-save hook runs before the event is saved. A plugin handler can take
// a while (minting a meeting room), and the save must count as in flight for
// that whole time, or a second click creates the new event twice.

const calendars = [
  { id: 'cal-1', name: 'Work', isDefault: true, myRights: { mayWriteAll: true, mayWriteOwn: true } },
] as unknown as Calendar[];

afterEach(() => {
  removeAllPluginHooks('test-plugin');
});

describe('EventModal form-save hook', () => {
  it('saves once when Save is pressed again while a plugin handler is running', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    calendarFormHooks.onCalendarEventFormSave.register('test-plugin', async () => {
      await gate;
      return { virtualLocation: 'https://meet.example.com/room-1' };
    });
    const onSave = vi.fn().mockResolvedValue(undefined);

    render(
      <EventModal
        calendars={calendars}
        defaultDate={new Date('2026-10-12T10:00:00')}
        defaultCalendarId="cal-1"
        onSave={onSave}
        onClose={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByPlaceholderText('form.title_example'), { target: { value: 'Sync' } });
    const save = screen.getByText('form.save');
    fireEvent.click(save);
    fireEvent.click(save);
    fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true });

    await act(async () => { release(); });
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    // Give a stray second save the chance to show up.
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(onSave).toHaveBeenCalledTimes(1);
    const data = onSave.mock.calls[0][0];
    expect(Object.values(data.virtualLocations)[0]).toMatchObject({ uri: 'https://meet.example.com/room-1' });
  });
});

describe('what a plugin fills in as the form is saved', () => {
  const existing = (over: Partial<CalendarEvent> = {}) => ({
    id: 'e1', uid: 'u1', title: 'Sync', start: '2026-10-12T10:00:00', duration: 'PT1H', timeZone: 'Europe/London',
    calendarIds: { 'cal-1': true }, isOrigin: true, ...over,
  }) as unknown as CalendarEvent;

  async function save(patch: CalendarEventFormSavePatch, event?: CalendarEvent, typed?: string) {
    const handler = vi.fn(async (_patch: CalendarEventFormSavePatch, _view: CalendarEventFormView) => patch);
    calendarFormHooks.onCalendarEventFormSave.register('test-plugin', handler);
    const onSave = vi.fn().mockResolvedValue(undefined);
    render(
      <EventModal event={event} calendars={calendars} defaultDate={new Date('2026-10-12T10:00:00')}
        defaultCalendarId="cal-1" onSave={onSave} onClose={vi.fn()} />,
    );
    if (event) fireEvent.click(screen.getByText('events.edit'));
    if (typed !== undefined) fireEvent.change(screen.getByLabelText('form.description'), { target: { value: typed } });
    await act(async () => { fireEvent.click(screen.getByText('form.save')); });
    return { onSave, handler, data: onSave.mock.calls[0]?.[0] as Partial<CalendarEvent> };
  }

  it('puts the location and the text into a new event', async () => {
    const { data } = await save({ location: 'https://meet.example.com/a', appendDescription: 'Join: https://meet.example.com/a' }, undefined, 'Agenda');
    expect(Object.values(data.locations!)[0]).toMatchObject({ name: 'https://meet.example.com/a' });
    expect(data.description).toBe('Agenda\n\nJoin: https://meet.example.com/a');
    expect(data).not.toHaveProperty('descriptionContentType');
    expect(data).not.toHaveProperty('virtualLocations');
  });

  it('keeps an HTML description as HTML, with the text as a paragraph', async () => {
    const { data } = await save({ appendDescription: 'Join <here>\nPIN 1' }, existing({ description: '<p><b>Agenda</b></p>', descriptionContentType: 'text/html' }));
    expect(data.description).toBe('<p><b>Agenda</b></p><p>Join &lt;here&gt;<br>PIN 1</p>');
    expect(data).not.toHaveProperty('descriptionContentType');
  });

  it('adds nothing on a later save that hands over the same text', async () => {
    const { data } = await save({ appendDescription: 'Join\nPIN 1' }, existing({ description: '<p>Agenda</p><p>Join<br>PIN 1</p>', descriptionContentType: 'text/html' }));
    expect(data).not.toHaveProperty('description');
  });

  it('clears the location for an empty string and leaves it alone without one', async () => {
    const event = existing({ locations: { l1: { '@type': 'Location', name: 'Room 4' } } as unknown as CalendarEvent['locations'] });
    expect((await save({ location: '' }, event)).data.locations).toBeNull();
    removeAllPluginHooks('test-plugin');
    cleanup();
    expect(Object.values((await save({}, event)).data.locations!)[0]).toMatchObject({ name: 'Room 4' });
  });

  it('ignores values that are not text', async () => {
    const { data } = await save({ location: 4, appendDescription: { html: '<b>x</b>' } } as never);
    expect(data).not.toHaveProperty('locations');
    expect(data).not.toHaveProperty('description');
  });

  it.each([
    [{ appendDescription: 'PIN 1' }, 'form.description', 'Agenda\n\nPIN 1'],
    [{ location: 'Room 4' }, 'form.location', 'Room 4'],
  ])('asks which occurrences of a series get %o, shown in the form, and adds it once', async (patch, label, shown) => {
    const { onSave } = await save(
      patch, existing({ recurrenceRules: [{ '@type': 'RecurrenceRule', frequency: 'weekly' }] as never, description: 'Agenda' }),
    );
    expect(onSave).not.toHaveBeenCalled();
    expect((screen.getByLabelText(label) as HTMLInputElement).value).toBe(shown);

    await act(async () => { fireEvent.click(screen.getByText('save_this_event')); });
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave.mock.calls[0][0].description).toBe(label === 'form.description' ? shown : 'Agenda');
  });
});

describe('Ctrl+Enter', () => {
  it('saves nothing while an event is only shown', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const event = {
      id: 'e1', uid: 'u1', title: 'Sync', start: '2026-10-12T10:00:00', duration: 'PT1H', calendarIds: { 'cal-1': true }, isOrigin: true,
    } as unknown as CalendarEvent;
    render(<EventModal event={event} calendars={calendars} onSave={onSave} onClose={vi.fn()} />);

    await act(async () => { fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true }); });
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('events.edit'));
    await act(async () => { fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true }); });
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
  });
});
