/** Places and groups used by registration and address search. Coordinates are approximate state-capital centres (used only as a coarse fallback). */
export interface NgState { name: string; capital: string; lat: number; lon: number }

export const NG_STATES: readonly NgState[] = [
  { name: 'Abia', capital: 'Umuahia', lat: 5.525, lon: 7.4906 }, { name: 'Adamawa', capital: 'Yola', lat: 9.2035, lon: 12.4954 },
  { name: 'Akwa Ibom', capital: 'Uyo', lat: 5.0377, lon: 7.9128 }, { name: 'Anambra', capital: 'Awka', lat: 6.21, lon: 7.07 },
  { name: 'Bauchi', capital: 'Bauchi', lat: 10.3158, lon: 9.8442 }, { name: 'Bayelsa', capital: 'Yenagoa', lat: 4.9267, lon: 6.2676 },
  { name: 'Benue', capital: 'Makurdi', lat: 7.7337, lon: 8.5214 }, { name: 'Borno', capital: 'Maiduguri', lat: 11.8333, lon: 13.15 },
  { name: 'Cross River', capital: 'Calabar', lat: 4.9517, lon: 8.322 }, { name: 'Delta', capital: 'Asaba', lat: 6.198, lon: 6.733 },
  { name: 'Ebonyi', capital: 'Abakaliki', lat: 6.3249, lon: 8.1137 }, { name: 'Edo', capital: 'Benin City', lat: 6.335, lon: 5.6037 },
  { name: 'Ekiti', capital: 'Ado-Ekiti', lat: 7.6211, lon: 5.2214 }, { name: 'Enugu', capital: 'Enugu', lat: 6.4584, lon: 7.5464 },
  { name: 'Federal Capital Territory', capital: 'Abuja', lat: 9.0765, lon: 7.3986 }, { name: 'Gombe', capital: 'Gombe', lat: 10.2897, lon: 11.1673 },
  { name: 'Imo', capital: 'Owerri', lat: 5.4836, lon: 7.0333 }, { name: 'Jigawa', capital: 'Dutse', lat: 11.7561, lon: 9.3388 },
  { name: 'Kaduna', capital: 'Kaduna', lat: 10.5105, lon: 7.4165 }, { name: 'Kano', capital: 'Kano', lat: 12.0022, lon: 8.5919 },
  { name: 'Katsina', capital: 'Katsina', lat: 12.9908, lon: 7.6018 }, { name: 'Kebbi', capital: 'Birnin Kebbi', lat: 12.4539, lon: 4.1975 },
  { name: 'Kogi', capital: 'Lokoja', lat: 7.8023, lon: 6.7333 }, { name: 'Kwara', capital: 'Ilorin', lat: 8.4966, lon: 4.5421 },
  { name: 'Lagos', capital: 'Ikeja', lat: 6.6018, lon: 3.3515 }, { name: 'Nasarawa', capital: 'Lafia', lat: 8.4939, lon: 8.5153 },
  { name: 'Niger', capital: 'Minna', lat: 9.6139, lon: 6.5569 }, { name: 'Ogun', capital: 'Abeokuta', lat: 7.1475, lon: 3.3619 },
  { name: 'Ondo', capital: 'Akure', lat: 7.2571, lon: 5.2058 }, { name: 'Osun', capital: 'Osogbo', lat: 7.7827, lon: 4.5418 },
  { name: 'Oyo', capital: 'Ibadan', lat: 7.3775, lon: 3.947 }, { name: 'Plateau', capital: 'Jos', lat: 9.8965, lon: 8.8583 },
  { name: 'Rivers', capital: 'Port Harcourt', lat: 4.8156, lon: 7.0498 }, { name: 'Sokoto', capital: 'Sokoto', lat: 13.0059, lon: 5.2476 },
  { name: 'Taraba', capital: 'Jalingo', lat: 8.8937, lon: 11.3596 }, { name: 'Yobe', capital: 'Damaturu', lat: 11.747, lon: 11.9608 },
  { name: 'Zamfara', capital: 'Gusau', lat: 12.1704, lon: 6.664 },
];
export const NG_STATE_NAMES: readonly string[] = NG_STATES.map((s) => s.name);

/** Trade groups and unions members can say they belong to (as supplied by the business; spelling as given; owner to confirm the full list). */
export const ASSOCIATIONS = ['NURTW', 'ACOMORAN', 'RTEAN', 'ASNAT', 'TRAAN', 'NATA', 'NUTMEN', 'AMWMF', 'NANTS', 'MAWA', 'NUTGTWN', 'None / other'] as const;

export const SEX_VALUES = ['female', 'male', 'other', 'prefer_not_to_say'] as const;
export const CONTRIBUTION_INTERVALS = ['daily', 'weekly', 'monthly'] as const;
export type ContributionInterval = (typeof CONTRIBUTION_INTERVALS)[number];

/**
 * Flexible contribution (PLACEHOLDER, benchmarked on micro-insurance and pay-as-you-go health schemes; owner sign-off pending):
 * a member chooses an amount and how often to pay. Cover bought = amount / daily rate, where the daily rate is the placeholder
 * plan price spread over its period. Smallest and largest single payment are limits, not prices.
 */
export const CONTRIBUTION_LIMITS = { minKobo: 10_000, maxKobo: 5_000_000 } as const;     // N100 to N50,000
export const coverDaysFor = (amountKobo: number, planKobo: number, planDays: number): number => Math.floor((amountKobo * planDays) / planKobo);

/** Waiting-time estimate shown to patients (PLACEHOLDER: minutes per consultation; owner to measure real values). */
export const QUEUE_RULES = { minutesPerConsultation: 10 } as const;
export const TRIAGE_PRIORITIES = ['emergency', 'urgent', 'routine'] as const;
export type TriagePriority = (typeof TRIAGE_PRIORITIES)[number];

/** Practising licence bodies (who issues the licence). Names are common usage; owner to confirm which are accepted. */
export const LICENCE_BODIES = { physician: 'MDCN', triage_nurse: 'NMCN' } as const;
export const LICENCE_RENEWAL_WARNING_DAYS = 30;
