/**
 * Page texts. They deliberately say nothing about who or what: no names, symptoms, diagnoses or categories
 * (Decision Brief safeguard: "no clinical details in notifications"). The recipient opens the queue (behind MFA).
 */
export const TEMPLATES = {
  red_flag_new: 'Pontera: a new urgent item needs your attention. Open the clinical queue.',
  red_flag_overdue: 'Pontera: an urgent item is OVERDUE. Open the clinical queue now.',
  break_glass_opened: 'Pontera: an emergency record access was opened and needs your review.',
  rx_needs_address: 'Pontera: your doctor has sent you medicine. Open the app and add where you are so we can find the nearest pharmacy.',
  rx_address_chase: 'Pontera: your medicine is still waiting for your address. Open the app and add it so we can send it to you.',
  contribution_due: 'Pontera: your cover is due for renewal. Open the app to add your contribution and stay covered.',
  rx_new_order: 'Pontera: a new order is waiting for your pharmacy. Open the pharmacy queue.',
  order_unrouted: 'Pontera: an order could not be sent to a pharmacy and needs attention.',
  rx_ready_delivery: 'Pontera: your medicine is ready and a rider is being arranged. Open the app for your handover code.',
  rx_ready_collection: 'Pontera: your medicine is ready for collection. Open the app for details.',
  rx_delivered: 'Pontera: your delivery is marked complete. If you did not receive it, contact support now.',
  delivery_problem_member: 'Pontera: there was a problem with your delivery. We will contact you.',
  delivery_failed_ops: 'Pontera: a delivery failed and needs attention.',
  call_open_member: 'Pontera: your doctor has opened your consultation. Open the app to join.',
  pharmacy_suspended: 'Pontera: a pharmacy was suspended because its licence or agreement lapsed. Open the network list.',
  lab_result_physician: 'Pontera: a lab result is ready for your review. Open your lab orders.',
  lab_critical_physician: 'Pontera: a CRITICAL lab result needs your attention now. Open your lab orders.',
  lab_released_member: 'Pontera: your doctor has released your lab results. Open the app to see them.',
} as const;
export type TemplateKey = keyof typeof TEMPLATES;
