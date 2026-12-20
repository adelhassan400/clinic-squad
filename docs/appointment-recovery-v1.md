# Appointment Recovery V1 — local implementation slice

Status: merged and deployed with the module disabled by default; Meta test-number onboarding is still pending, so live WhatsApp delivery is not proven end to end.

## What exists

- Additive migration: `lib/db/migrations/20261220_appointment_recovery_v1.sql`.
- Optional per-clinic settings. The module is disabled by default.
- Clinic services with duration and optional recall interval.
- Cancellation waitlist separate from the daily in-clinic queue.
- Appointment doctor/service/duration/confirmation/source/cancellation fields.
- Confirmation and final-reminder tasks when the module is enabled.
- Cancellation matching by doctor, service, duration, date, preferred time,
  same-day acceptance, priority, and waiting age.
- One active slot offer per cancelled appointment.
- Atomic slot acceptance that creates the recovered appointment and checks for
  an already-filled slot inside a transaction.
- WhatsApp provider abstraction with a safe disabled provider and a Meta
  Cloud API adapter. Live Meta delivery requires both
  `WHATSAPP_PROVIDER=meta` in the deployment and `whatsappProvider=meta`
  plus the clinic phone-number ID in clinic settings.
- Meta webhook verification (`GET`), signed message/status webhooks (`POST`),
  button-context binding, and provider-message idempotency for
  confirm/cancel/reschedule/slot accept/decline/opt-out actions.
- Internal scheduler endpoint for all enabled clinics, atomic task claiming,
  stale-claim recovery, bounded retries, offer expiry/next candidate,
  no-response escalation, clinic time-zone conversion, and quiet hours.
- Egyptian/international phone normalization and opt-out checks before send.
- Metrics for confirmations, patient cancellations, no-response, no-show,
  offers, filled slots, recovered appointments, estimated recovered value, and
  queued/sent/failed messages.
- Settings include timing, one owner metrics card, and simple clinic-service
  management. Provider and sender ID are platform-managed and hidden from
  clinic users. The cancellation-waitlist page captures doctor, service,
  date range, preferred time, and same-day acceptance, and shows follow-up
  tasks in plain language. The nav item is shown only when the module is
  enabled and the role may operate it.
- Patient creation records WhatsApp appointment-message consent or opt-out.

## Pricing and entitlement

- Basic is EGP 400/month and does not include Appointment Recovery.
- Premium is EGP 1,499/month and includes Appointment Recovery with up to
  1,500 Utility WhatsApp messages per clinic per month.
- The existing free trial grants Premium entitlements, so an active trial can
  test Appointment Recovery. An expired trial cannot.
- Basic/expired clinics see an upgrade message in Settings. The API returns
  `403 appointment_recovery_premium_required` for recovery settings changes,
  services, waitlist, tasks, metrics, and manual processing. Internal
  scheduling, cancellation offers, due-task sending, and non-opt-out webhook
  actions also stop if a clinic downgrades. Patient opt-out is still recorded.
- Sending stops safely at 1,500 sent/delivered/read Utility messages in the
  calendar month. The published overage price is EGP 0.75/message, but overage
  billing/collection is not built yet, so messages are not sent beyond the
  included limit.
- Plan prices can be overridden by the stored global Platform Settings row.
  Changing code defaults does not rewrite an existing production row or an
  existing customer's subscription; a superadmin must update Platform
  Settings to Basic 400 / Premium 1499 for the stored production price to
  change.

## Roles

- Settings/services: clinic founder, admin, manager, or superadmin.
- Waitlist/tasks/metrics: founder, admin, manager, secretary, or superadmin.
- Doctor: confirmation badge only in this slice.
- Nurse/assistant: no recovery module access.

## What is deliberately not live

- The Clinic Squad Meta app exists, but test-number onboarding, approved
  templates, production number/payment, and live end-to-end delivery remain
  pending.
- No cron has been scheduled in production. The internal endpoint exists, but
  Vercel/external scheduling still needs deployment approval and a secret.
- Overage billing/collection beyond 1,500 Utility messages is not built yet; sending stops at the included limit.
- Recall task type exists in the data model, but automatic recall generation
  is not enabled in this slice.

## Meta direct configuration

Deployment secrets/configuration (never commit real values):

- `WHATSAPP_PROVIDER=meta`
- `WHATSAPP_ACCESS_TOKEN`
- `WHATSAPP_APP_SECRET`
- `WHATSAPP_VERIFY_TOKEN`
- `WHATSAPP_GRAPH_API_VERSION` (optional; defaults to `v22.0`)
- `WHATSAPP_SCHEDULER_SECRET` or `CRON_SECRET`

Per clinic (platform/superadmin-managed only; hidden from clinic settings):

- `whatsappProvider=meta`
- `whatsappSenderId=<Meta phone-number ID for the dedicated clinic number>`

Approved Arabic template names expected by the scheduler:

- `appointment_confirmation_ar`
- `appointment_final_reminder_ar`
- `appointment_slot_offer_ar`

Template body parameter order:

1. Patient name
2. Clinic name
3. Doctor name
4. Service name
5. Date
6. Time
7. Offer expiry time (slot-offer template only)

Confirmation quick replies, in order: confirm, reschedule, cancel.
Slot-offer quick replies, in order: accept, decline.
The scheduler supplies signed-context payloads through Meta quick-reply
button parameters; template button labels remain clinic-approved copy.

Recommended Arabic template copy:

- Confirmation: `أهلًا {{1}}، ده تأكيد لموعدك في {{2}} مع {{3}} لخدمة {{4}} يوم {{5}} الساعة {{6}}. من فضلك اختر تأكيد أو تغيير الموعد أو إلغاء.`
- Final reminder: `أهلًا {{1}}، بنفكرك بموعدك في {{2}} مع {{3}} لخدمة {{4}} يوم {{5}} الساعة {{6}}. لو مش هتقدر تيجي، بلغنا بدري عشان نقدر نساعد مريض تاني.`
- Slot offer: `أهلًا {{1}}، فتح مكان في {{2}} مع {{3}} لخدمة {{4}} يوم {{5}} الساعة {{6}}. المكان محجوز لك مؤقتًا لحد {{7}}. اختر قبول أو رفض.`

Lowest-cost scheduler: call the endpoint every five minutes from the existing
hosting cron or a free external cron service. Do not add a GitHub Actions
workflow unless the GitHub App has workflow-write permission.

Scheduler call, every five minutes in production:

```http
POST /api/internal/appointment-recovery/process-due
Authorization: Bearer <WHATSAPP_SCHEDULER_SECRET>
```

## Activation order

1. Apply the additive migration before deploying code that reads the new tables.
2. Deploy with the module disabled.
3. Configure services and enable one Premium or active-trial pilot clinic.
4. Create the dedicated clinic number in Meta, approve templates, configure
   deployment secrets, and set the clinic phone-number ID.
5. Schedule the internal process-due endpoint every five minutes.
6. Pilot with one clinic and measure replies, early cancellations, filled
   slots, staff burden, and message cost before general activation.
