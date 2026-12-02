// The notification layer against a mockNotifs Notifee: checks what gets scheduled,
// shown and removed as the user answers reminders.

type Stored = { notification: any; trigger?: any };

const mockNotifs = {
  triggers: new Map<string, Stored>(),
  displayed: new Map<string, Stored>(),
  /** Android shows a scheduled notification. */
  fire(id: string) {
    const t = mockNotifs.triggers.get(id)!;
    mockNotifs.triggers.delete(id);
    mockNotifs.displayed.set(id, { notification: t.notification });
  },
  reset() {
    mockNotifs.triggers.clear();
    mockNotifs.displayed.clear();
  },
};

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

jest.mock('../src/notify/driver', () => {
  const enums = {
    ...jest.requireActual('react-native-notify-kit/dist/types/Notification.js'),
    ...jest.requireActual('react-native-notify-kit/dist/types/NotificationAndroid.js'),
    ...jest.requireActual('react-native-notify-kit/dist/types/Trigger.js'),
  };
  const api = {
    getNotificationSettings: async () => ({ authorizationStatus: 1, android: { alarm: 1 } }),
    createTriggerNotification: async (notification: any, trigger: any) => {
      if (trigger.timestamp <= Date.now()) throw new Error('timestamp must be in the future');
      mockNotifs.triggers.set(notification.id, { notification, trigger });
    },
    getTriggerNotifications: async () => Array.from(mockNotifs.triggers.values()),
    getTriggerNotificationIds: async () => Array.from(mockNotifs.triggers.keys()),
    cancelTriggerNotification: async (id: string) => void mockNotifs.triggers.delete(id),
    displayNotification: async (notification: any) => void mockNotifs.displayed.set(notification.id, { notification }),
    getDisplayedNotifications: async () =>
      Array.from(mockNotifs.displayed.entries()).map(([id, d]) => ({ id, notification: d.notification })),
    cancelDisplayedNotification: async (id: string) => void mockNotifs.displayed.delete(id),
    cancelNotification: async (id: string) => {
      mockNotifs.displayed.delete(id);
      mockNotifs.triggers.delete(id);
    },
  };
  return { __esModule: true, default: api, ...enums };
});

import { EventType } from 'react-native-notify-kit/dist/types/Notification.js';
import { markStep } from '../src/engine/actions';
import { apptNotifId, physioNotifId, saveAppointment, setPhysioDaily } from '../src/engine/physio';
import { runId, runsForDay, stepNotifId } from '../src/engine/runs';
import { atTime, MINUTE } from '../src/lib/time';
import { CH_DOSE, CH_DOSE_BARK, CH_DOSE_QUIET, CH_WAIT } from '../src/notify/channels';
import { BRAVO_ID } from '../src/notify/content';
import { handleEvent } from '../src/notify/events';
import { readLog } from '../src/notify/log';
import { syncNotifications } from '../src/notify/sync';
import { getData, replaceAll, update } from '../src/store/store';
import { sampleData } from './fixtures';

const DAY = '2026-10-12';
const t = (hhmm: string) => atTime(DAY, hhmm);
const EYES = runId('eyes-am-pm', DAY, '09:00');
const BLINKDROPS = stepNotifId(EYES, 0);
const TEARSHIELD = stepNotifId(EYES, 1);

const at = (hhmm: string) => jest.setSystemTime(t(hhmm));
const press = (id: string, action: string) =>
  handleEvent(
    {
      type: EventType.ACTION_PRESS,
      detail: { notification: mockNotifs.displayed.get(id)!.notification, pressAction: { id: action } },
    },
    false,
  );

beforeAll(async () => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
  at('07:00');
  await getData(); // fresh install starts empty…
  await replaceAll(sampleData(Date.now())); // …then Mario's schedule is entered at 07:00
});

it('schedules the day ahead', async () => {
  await syncNotifications();
  expect(mockNotifs.triggers.get(BLINKDROPS)?.trigger.timestamp).toBe(t('09:00'));
  const { notification } = mockNotifs.triggers.get(BLINKDROPS)!;
  expect(notification.title).toBe('Ώρα για Blinkdrops, Μάριο!');
  // Notifee reads the text as HTML, so new lines must be <br>.
  expect(notification.android.style.text).toBe('<b>1 σταγόνα σε κάθε μάτι</b><br><i>Μετά: Tearshield σε 20 λεπτά</i>');
  expect(mockNotifs.triggers.has(TEARSHIELD)).toBe(false); // only after Blinkdrops is given
  expect(mockNotifs.triggers.size).toBeGreaterThan(30); // about a week
});

it('says an hour before that a dose is coming up, quietly, with a timer', async () => {
  const SOON = `${BLINKDROPS}~soon`;
  const { notification, trigger } = mockNotifs.triggers.get(SOON)!;
  expect(trigger.timestamp).toBe(t('08:00'));
  expect(notification.title).toBe('Σε λίγο: Blinkdrops στις 09:00');
  expect(notification.android.channelId).toBe(CH_WAIT);
  expect(notification.android).toMatchObject({ showChronometer: true, chronometerDirection: 'down', timestamp: t('09:00') });
  expect(notification.android.actions.map((a: { title: string }) => a.title)).toEqual(['Το έδωσα νωρίτερα']);
  expect(notification.body).toBe('1 σταγόνα σε κάθε μάτι');
  expect(mockNotifs.triggers.has(`${TEARSHIELD}~soon`)).toBe(false); // the chain has its own countdown

  at('08:00');
  mockNotifs.fire(SOON);
  await handleEvent({ type: EventType.DELIVERED, detail: { notification } }, false);
  expect(mockNotifs.displayed.has(SOON)).toBe(true);

  // Swiped away: it stays away, and the reminder still comes at 09:00.
  at('08:10');
  mockNotifs.displayed.delete(SOON);
  await handleEvent({ type: EventType.DISMISSED, detail: { notification } }, false);
  await syncNotifications();
  expect(mockNotifs.displayed.has(SOON)).toBe(false);
  expect(mockNotifs.triggers.get(BLINKDROPS)?.trigger.timestamp).toBe(t('09:00'));
});

it('repeats an unanswered reminder', async () => {
  at('09:00');
  mockNotifs.fire(BLINKDROPS);
  await handleEvent(
    { type: EventType.DELIVERED, detail: { notification: mockNotifs.displayed.get(BLINKDROPS)!.notification } },
    false,
  );
  expect(mockNotifs.triggers.get(BLINKDROPS)?.trigger.timestamp).toBe(t('09:10'));
  expect(mockNotifs.triggers.get(BLINKDROPS)?.notification.title).toBe('Ξέχασες το Blinkdrops;');
  expect(mockNotifs.displayed.has(BLINKDROPS)).toBe(true);
});

it('notes in the log what happened and why', async () => {
  const lines = await readLog();
  expect(lines.some(l => l.includes(`event DELIVERED ${BLINKDROPS} background`))).toBe(true);
  expect(lines.some(l => l.includes(`sync (reminder shown): due [${BLINKDROPS} since 09:00:00`))).toBe(true);
  expect(lines.some(l => l.includes(`set alarm ${BLINKDROPS} at 09:10:00`))).toBe(true);
});

it('brings it back quietly when swiped away', async () => {
  at('09:02');
  const notification = mockNotifs.displayed.get(BLINKDROPS)!.notification;
  mockNotifs.displayed.delete(BLINKDROPS);
  await handleEvent({ type: EventType.DISMISSED, detail: { notification } }, false);
  expect(mockNotifs.displayed.get(BLINKDROPS)?.notification.android.channelId).toBe(CH_DOSE_QUIET);
});

it('schedules the next medicine from the moment "Το έδωσα" is pressed', async () => {
  at('09:04');
  await press(BLINKDROPS, 'give');
  expect(mockNotifs.displayed.has(BLINKDROPS)).toBe(false);
  expect(mockNotifs.triggers.has(BLINKDROPS)).toBe(false);
  expect(mockNotifs.triggers.get(TEARSHIELD)?.trigger.timestamp).toBe(t('09:24'));
  expect(mockNotifs.triggers.get(TEARSHIELD)?.notification.android.channelId).toBe(CH_DOSE_BARK);
  expect(mockNotifs.displayed.has(`${TEARSHIELD}~wait`)).toBe(true); // countdown
});

it('snoozes from the notification', async () => {
  at('09:24');
  mockNotifs.fire(TEARSHIELD);
  await press(TEARSHIELD, 'snooze');
  expect(mockNotifs.displayed.has(TEARSHIELD)).toBe(false);
  expect(mockNotifs.triggers.get(TEARSHIELD)?.trigger.timestamp).toBe(t('09:54')); // half an hour
});

it('ignores a button on a reminder that was already answered', async () => {
  at('09:55');
  mockNotifs.fire(TEARSHIELD);
  const stale = mockNotifs.displayed.get(TEARSHIELD)!.notification;
  await press(TEARSHIELD, 'give');
  const given = (await getData()).runs[EYES].marks[1].at;
  await handleEvent(
    { type: EventType.ACTION_PRESS, detail: { notification: stale, pressAction: { id: 'snooze' } } },
    false,
  );
  expect((await getData()).runs[EYES].marks[1].at).toBe(given);
  expect(mockNotifs.triggers.has(TEARSHIELD)).toBe(false);
});

it('moves one reminder to another time only that day', async () => {
  const evening = runId('eyes-am-pm', DAY, '21:00');
  const tomorrow = runId('eyes-am-pm', '2026-10-13', '21:00');
  await update(d => {
    d.runs[evening] = {
      id: evening,
      routineId: 'eyes-am-pm',
      date: DAY,
      time: '21:00',
      startAt: t('22:15'),
      marks: {},
      snoozed: {},
    };
  });
  await syncNotifications();
  expect(mockNotifs.triggers.get(stepNotifId(evening, 0))?.trigger.timestamp).toBe(t('22:15'));
  expect(mockNotifs.triggers.get(stepNotifId(tomorrow, 0))?.trigger.timestamp).toBe(atTime('2026-10-13', '21:00'));
});

it('gives a dose early from the heads-up', async () => {
  const NOON = stepNotifId(runId('eyes-noon', DAY, '15:00'), 0);
  at('14:00');
  mockNotifs.fire(`${NOON}~soon`);
  at('14:30');
  await press(`${NOON}~soon`, 'give');
  expect((await getData()).runs[runId('eyes-noon', DAY, '15:00')].marks[0].at).toBe(t('14:30'));
  expect(mockNotifs.displayed.has(`${NOON}~soon`)).toBe(false);
  expect(mockNotifs.triggers.has(NOON)).toBe(false); // no reminder at 15:00
});

it('shows the heads-up at once for a dose moved to less than an hour away', async () => {
  const evening = runId('eyes-am-pm', DAY, '21:00');
  at('21:40');
  await syncNotifications();
  const soon = mockNotifs.displayed.get(`${stepNotifId(evening, 0)}~soon`)?.notification;
  expect(soon?.title).toBe('Σε λίγο: Blinkdrops στις 22:15'); // moved there in the test above
  expect(soon?.android.timeoutAfter).toBe(35 * MINUTE);
});

it('says well done after the last dose of the day', async () => {
  at('22:20');
  const open = runsForDay(await getData(), DAY, Date.now())
    .flatMap(run => run.steps.map(step => ({ run, step })))
    .filter(({ step }) => step.status !== 'given' && step.status !== 'skipped');
  const last = open.pop()!;
  await update(d => {
    for (const { run, step } of open) markStep(d, run.id, step.index, 'given', Date.now());
  });
  expect(mockNotifs.displayed.has(BRAVO_ID)).toBe(false);

  const notification = { id: last.step.notifId, data: { runId: last.run.id, index: String(last.step.index) } };
  await handleEvent({ type: EventType.ACTION_PRESS, detail: { notification, pressAction: { id: 'give' } } }, false);
  const bravo = mockNotifs.displayed.get(BRAVO_ID)?.notification;
  expect(bravo?.title).toBe('Μπράβο Μάριο!');
  expect(bravo?.body).toContain('Επόμενο: αύριο στις 09:00');
});

it('uses the usual sound when barking is off', async () => {
  await update(d => {
    d.settings.bark = false;
  });
  await syncNotifications();
  const doses = Array.from(mockNotifs.triggers.values()).filter(n => n.notification.data.kind === 'dose');
  expect(new Set(doses.map(n => n.notification.android.channelId))).toEqual(new Set([CH_DOSE]));
});

it('speaks English when the language is English', async () => {
  await update(d => {
    d.settings.language = 'en';
    d.settings.petName = 'Mario';
  });
  await syncNotifications();
  const tomorrow = runId('eyes-am-pm', '2026-10-13', '09:00');
  const { notification } = mockNotifs.triggers.get(stepNotifId(tomorrow, 0))!;
  expect(notification.title).toBe('Time for Blinkdrops, Mario!');
  expect(notification.android.style.text).toBe('<b>1 σταγόνα σε κάθε μάτι</b><br><i>Next: Tearshield in 20 minutes</i>');
  expect(notification.android.actions.map((a: { title: string }) => a.title)).toEqual(['I gave it', 'Later 30 minutes']);

  // Back to Greek: the scheduled reminders are rewritten.
  await update(d => {
    d.settings.language = 'el';
    d.settings.petName = 'Μάριο';
  });
  await syncNotifications();
  expect(mockNotifs.triggers.get(stepNotifId(tomorrow, 0))!.notification.title).toBe('Ώρα για Blinkdrops, Μάριο!');
});

describe('physio', () => {
  const DAY2 = '2026-10-13';
  const PHYSIO = physioNotifId(DAY2);
  const at2 = (hhmm: string, day = DAY2) => jest.setSystemTime(atTime(day, hhmm));

  it('reminds at the physio time, with buttons for the watch', async () => {
    at2('08:00');
    await update(d => setPhysioDaily(d, true, DAY2));
    await syncNotifications();
    const { notification, trigger } = mockNotifs.triggers.get(PHYSIO)!;
    expect(trigger.timestamp).toBe(atTime(DAY2, '18:00'));
    expect(notification.title).toBe('Ώρα για φυσικοθεραπεία, Μάριο!');
    expect(notification.android.actions.map((a: { title: string }) => a.title)).toEqual(['Έγινε', 'Αργότερα 1 ώρα']);
  });

  it('moves it an hour with "Αργότερα"', async () => {
    at2('18:00');
    mockNotifs.fire(PHYSIO);
    await press(PHYSIO, 'physio-later');
    expect(mockNotifs.displayed.has(PHYSIO)).toBe(false);
    expect(mockNotifs.triggers.get(PHYSIO)?.trigger.timestamp).toBe(atTime(DAY2, '19:00'));
  });

  it('comes back quietly when swiped away', async () => {
    at2('19:00');
    mockNotifs.fire(PHYSIO);
    const notification = mockNotifs.displayed.get(PHYSIO)!.notification;
    mockNotifs.displayed.delete(PHYSIO);
    await handleEvent({ type: EventType.DISMISSED, detail: { notification } }, false);
    expect(mockNotifs.displayed.get(PHYSIO)?.notification.android.channelId).toBe(CH_DOSE_QUIET);
  });

  it('marks the day done from the notification', async () => {
    at2('19:05');
    await press(PHYSIO, 'physio-done');
    expect((await getData()).physio.done[DAY2]?.at).toBe(atTime(DAY2, '19:05'));
    expect(mockNotifs.displayed.has(PHYSIO)).toBe(false);
    expect(mockNotifs.triggers.has(PHYSIO)).toBe(false);
    const tomorrow = mockNotifs.triggers.get(physioNotifId('2026-10-14'));
    expect(tomorrow?.trigger.timestamp).toBe(atTime('2026-10-14', '18:00'));
  });

  it('reminds an hour before a visit, until the visit starts', async () => {
    const VISIT = apptNotifId('v1');
    await update(d => saveAppointment(d, { id: 'v1', at: atTime('2026-10-14', '17:30'), note: 'Υδροθεραπεία' }));
    await syncNotifications();
    const { notification, trigger } = mockNotifs.triggers.get(VISIT)!;
    expect(trigger.timestamp).toBe(atTime('2026-10-14', '16:30'));
    expect(notification.title).toBe('Ραντεβού φυσικοθεραπείας στις 17:30');
    expect(notification.body).toBe('Σε 1 ώρα.<br>Υδροθεραπεία');

    at2('16:30', '2026-10-14');
    mockNotifs.fire(VISIT);
    await syncNotifications();
    expect(mockNotifs.displayed.has(VISIT)).toBe(true);
    at2('17:31', '2026-10-14');
    await syncNotifications();
    expect(mockNotifs.displayed.has(VISIT)).toBe(false);
  });
});
