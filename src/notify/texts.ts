// What a notification says. Short, for a locked screen that others can see
// too: no amounts.
import type { OrganizationRow } from '../organizations/types';
import type { Task } from '../excise/tasks';

export type Notified = 'return' | 'declaration' | 'declaration_send' | 'reading';
interface Texts {
  title: string;
  practice: string;
  lab: string;
  mailOff: string;
  welcomeTitle: string;
  welcome: string;
  late: string;
  today: string;
  tomorrow: string;
  tasks: Record<Notified, (a: Record<string, string | number | null>) => string>;
}
const day = (d: unknown) => String(d).slice(5).split('-').reverse().map(Number).join('/');

const TEXTS: Record<string, Texts> = {
  nl: {
    title: 'Te doen in de brouwerij',
    practice: 'oefening',
    lab: 'labo',
    mailOff: 'Deze mail zet je uit bij Instellingen, Voorkeuren.',
    welcomeTitle: 'Meldingen staan aan',
    welcome: '’s Ochtends hoor je het als er iets dringend is.',
    late: 'Te laat',
    today: 'Vandaag',
    tomorrow: 'Morgen',
    tasks: {
      return: (a) => `accijnsaangifte ${day(a.from)} - ${day(a.to)} indienen`,
      declaration: (a) => `brouwaangifte maken voor ${a.beer} (brouwsel ${a.number})`,
      declaration_send: (a) => `brouwaangifte ${a.number} indienen`,
      reading: (a) => `gisting meten van ${a.beer} (brouwsel ${a.number})`,
    },
  },
  fr: {
    title: 'À faire à la brasserie',
    practice: 'exercice',
    lab: 'labo',
    mailOff: 'Vous désactivez cet e-mail dans Paramètres, Préférences.',
    welcomeTitle: 'Les notifications sont activées',
    welcome: 'Vous serez averti le matin s’il y a quelque chose d’urgent.',
    late: 'En retard',
    today: 'Aujourd’hui',
    tomorrow: 'Demain',
    tasks: {
      return: (a) => `introduire la déclaration d’accises ${day(a.from)} - ${day(a.to)}`,
      declaration: (a) => `faire la déclaration de brassage pour ${a.beer} (brassin ${a.number})`,
      declaration_send: (a) => `introduire la déclaration de brassage ${a.number}`,
      reading: (a) => `mesurer la fermentation de ${a.beer} (brassin ${a.number})`,
    },
  },
  en: {
    title: 'To do at the brewery',
    practice: 'practice',
    lab: 'lab',
    mailOff: 'You turn this email off under Settings, Preferences.',
    welcomeTitle: 'Notifications are on',
    welcome: 'You will hear in the morning when something is urgent.',
    late: 'Overdue',
    today: 'Today',
    tomorrow: 'Tomorrow',
    tasks: {
      return: (a) => `file the excise return ${day(a.from)} - ${day(a.to)}`,
      declaration: (a) => `make the brewing declaration for ${a.beer} (brew ${a.number})`,
      declaration_send: (a) => `file brewing declaration ${a.number}`,
      reading: (a) => `measure the fermentation of ${a.beer} (brew ${a.number})`,
    },
  },
};
export const textsIn = (locale: OrganizationRow['locale']): Texts => TEXTS[locale] ?? TEXTS.nl;

export function line(t: Texts, task: Task, days: number): string {
  return `${days < 0 ? t.late : days === 0 ? t.today : t.tomorrow}: ${t.tasks[task.kind as Notified](task.about)}`;
}
