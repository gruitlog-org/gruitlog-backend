// Errors meant for the person at the screen: a stable `code` next to the
// Dutch `error` text, so a screen can say it in its own language. Errors
// that mean a bug or a misbehaving client stay plain { error } in English.
import { json } from './http';

export type ErrorParams = Record<string, string | number>;

// code -> Dutch text; `{name}` is filled from params[name].
export const ERROR_TEXTS = {
  not_allowed: 'Je hebt hier geen toegang toe',
  org_creation_disabled: 'Op deze installatie kan geen brouwerij meer bijgemaakt worden',
  not_instance_admin: 'Alleen de beheerder van deze installatie kan een brouwerij aanmaken',
  name_required: 'Geef een naam',
  text_too_long: 'Deze tekst is te lang (hoogstens {max} tekens)',
  email_invalid: 'Dit is geen geldig e-mailadres',
  already_member: 'Dit e-mailadres is al uitgenodigd of al lid',
  member_not_found: 'Dit lid bestaat niet (meer)',
  last_admin: 'Er moet minstens één beheerder overblijven',
  own_membership: 'Je kan jezelf niet verwijderen - vraag het een andere beheerder',
  not_found: 'Dit bestaat niet (meer)',
  name_taken: 'Deze naam bestaat al',
  reason_required: 'Geef een reden',
  quantity_invalid: 'Geef een hoeveelheid groter dan nul',
  number_out_of_range: 'Dit getal kan niet kloppen',
  date_future: 'Deze datum moet nog komen',
  unit_in_use: 'De eenheid kan niet meer veranderen: er zijn al loten van deze grondstof',
  import_changed: 'Intussen voegde iemand iets toe. Er is niets geïmporteerd: kies het bestand opnieuw.',
  stock_only_practising: 'Voorraad importeren kan enkel zolang je oefent. Boek ze als een levering.',
  import_line: 'Lijn {line} klopt niet. Er is niets toegevoegd.',
  lot_required: 'Geef een lotnummer',
  lot_no_taken: 'Dit lotnummer bestaat al voor deze verpakking',
  recipe_empty: 'Zet minstens één grondstof in het recept',
  stock_too_low: 'Er is niet genoeg voorraad voor deze boeking',
  nothing_to_record: 'De telling klopt met de voorraad: er is niets te boeken',
  already_reversed: 'Deze boeking is al teruggedraaid',
  reversal_is_final: 'Een teruggedraaide boeking kan je niet nog eens terugdraaien. Boek ze opnieuw.',
  brew_in_use: 'Dit brouwsel kan niet geannuleerd worden: er zijn grondstoffen op geboekt',
  brew_cancelled: 'Dit brouwsel is geannuleerd',
  different_beers: 'Deze brouwsels zijn van verschillende bieren. Kies welk bier het nu is.',
  week_not_over: 'Deze week is nog niet voorbij',
  return_changed: 'De cijfers zijn intussen veranderd. Kijk ze opnieuw na.',
  needs_a_person: 'Deze week bevat een product dat gruitlog niet kan berekenen. Vraag het na bij de douane.',
  rate_not_confirmed: 'Bevestig eerst het accijnstarief voor {year}',
  conditions_required: 'Het verlaagde tarief geldt alleen als de brouwerij aan de voorwaarden voldoet',
  reference_required: 'Geef het nummer dat je van de douane kreeg',
  brew_declared: 'Dit brouwsel staat al op een brouwaangifte',
  already_filed: 'Dit is al ingediend',
  shipment_incomplete: 'Een levering onder schorsing heeft een klant en een e-AD-nummer nodig',
  restore_not_empty: 'Een back-up terugzetten kan alleen in een lege brouwerij, en hier staat al iets in',
  restore_already_here: 'Deze back-up staat al in een andere brouwerij op deze installatie',
  push_not_possible: 'Meldingen lukken niet in deze browser',
  copy_only_real: 'Een oefenkopie maak je van een brouwerij die echt gestart is',
  copy_exists: 'Er is al een oefenkopie. Gooi ze eerst weg.',
  copy_stays: 'Dit is een oefenkopie. Echt starten kan hier niet: je echte brouwerij staat er al.',
  mail_not_set: 'Er is geen e-mail ingesteld op deze installatie',
  mail_failed: 'De mail kon niet verstuurd worden: {reason}',
  mail_too_many: 'Te veel testmails. Probeer het over een uur opnieuw.',
  started_for_real: 'Deze brouwerij is echt gestart: het register kan niet meer gewist worden',
  restore_practice: 'Dit is een back-up van een oefening. Die kan niet in een brouwerij die echt gestart is.',
  backup_damaged: 'Dit bestand is geen volledige back-up. Er is niets teruggezet.',
} as const satisfies Record<string, string>;

export type ErrorCode = keyof typeof ERROR_TEXTS;

export function errorText(code: ErrorCode, params?: ErrorParams): string {
  return ERROR_TEXTS[code].replace(/\{(\w+)\}/g, (placeholder, name: string) => (params?.[name] !== undefined ? String(params[name]) : placeholder));
}

export function errorJson(code: ErrorCode, status: number, params?: ErrorParams): Response {
  return json({ error: errorText(code, params), code, ...(params ? { params } : {}) }, status);
}
