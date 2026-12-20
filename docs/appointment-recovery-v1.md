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
- No pricing/message allowance enforcement yet.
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
- `WHATSAPP_MONTHLY_MESSAGE_LIMIT` (optional; defaults to `1500` sent
  messages per clinic per month as a cost guard)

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
3. Configure services and enable one pilot clinic.
4. Create the dedicated clinic number in Meta, approve templates, configure
   deployment secrets, and set the clinic phone-number ID.
5. Schedule the internal process-due endpoint every five minutes.
6. Pilot with one clinic and measure replies, early cancellations, filled
   slots, staff burden, and message cost before general activation.
