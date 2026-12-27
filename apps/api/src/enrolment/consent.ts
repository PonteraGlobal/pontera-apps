/**
 * Consent purposes and wording. PLACEHOLDER: the wording below is not legal text and has not been approved by the DPO or counsel
 * (finding F-85). Records store the wording VERSION shown, so replacing the text later never rewrites what someone agreed to.
 */
export const CONSENT_WORDING_VERSION = 'placeholder-v0';

export const CONSENT_PURPOSES = [
  'care_delivery', 'share_with_cover_partner', 'contact_sms', 'contact_whatsapp', 'ai_processing', 'analytics', 'group_status_sharing',
] as const;
export type ConsentPurpose = (typeof CONSENT_PURPOSES)[number];

export const CONSENT_COPY: Record<ConsentPurpose, { title: string; text: string; required: boolean }> = {
  care_delivery: { title: 'Care', text: 'Pontera and the doctors, pharmacies and laboratories it works with may use my health information to give me care.', required: true },
  share_with_cover_partner: { title: 'Cover partner', text: 'Pontera may share the details needed to manage my cover with its health cover partner.', required: false },
  contact_sms: { title: 'Text messages', text: 'Pontera may send me text messages about my care and cover. They will not contain my health details.', required: false },
  contact_whatsapp: { title: 'WhatsApp', text: 'Pontera may message me on WhatsApp about my care and cover.', required: false },
  ai_processing: { title: 'Computer-assisted questions', text: 'Pontera may use computer assistance to help organise what I tell it before a doctor sees it. A doctor always makes the decisions.', required: false },
  analytics: { title: 'Improving the service', text: 'Pontera may use information about how the service is used, without my name, to improve it.', required: false },
  group_status_sharing: { title: 'Group', text: 'My group administrator may see whether my cover is active. They never see my health information.', required: false },
};

export const isPurpose = (s: string): s is ConsentPurpose => (CONSENT_PURPOSES as readonly string[]).includes(s);

/** PLACEHOLDER limits until the dependant, group and agent rules are decided (findings F-84, F-86, F-87). */
// maxDependants 5 = NHIA-style family cover (spouse + 4 children under 18); ageOfMajority 18 follows the Child's Rights Act. Benchmarks, sign-off pending.
export const LIMITS = { maxDependants: 5, ageOfMajority: 18, maxBatch: 50, maxAgentItemsPerHour: 200 } as const;
