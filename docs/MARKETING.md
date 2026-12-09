# Tymo website roadmap

## End goal

A business owner can visit Tymo, understand what changes for their customers
and staff, try a sample booking, and book a demo call at a time that suits
them. On the call, the Tymo team scopes their setup and agrees a clear next
step. An approved pilot moves from a quote to a branded booking page and
staff onboarding.
Success is a first real booking that staff can approve and reconcile.

Start with businesses that rent fields and courts. Keep the main site useful
to anyone who sells time or space. Use facility examples to explain how
approval, pricing and availability work in practice.

## Release sequence

| Stage | What the site and team need | How to verify it |
| --- | --- | --- |
| Demo booking | Show **Book a demo** from the main navigation, hero and closing section. Let a prospect pick a 15-minute Google Meet time, answer a few questions, and leave with Google's calendar invite. Save the booking, email the team, and let authorized operators review it. | Book from desktop and a 375px phone, check the calendar event, team email and saved record, and cover validation, a slot taken mid-booking, retry, reschedule and cancel. |
| Qualify and respond | Show who Tymo serves, what's included in setup, and answers about approvals, payments and support. Give the team a shared inbox with an owner and status for each demo. | Follow a sample demo from booking to a held call, documented notes and a scoped quote. Verify notifications through an approved sender and inbox. |
| Pilot onboarding | Turn an accepted quote into a setup checklist for the facility's branding, resources, hours, rules, staff and payout account. Give the owner a sandbox to try it. | Have a pilot operator configure a facility and complete a test approval, cancellation and refund. |
| Live booking | Let renters use the facility's branded page and authorized staff manage requests and payouts. Give owners a clear support path. | Verify production payments, email, access controls, and the first authorized pilot booking before promising live availability. |

Track demos booked and held, quotes accepted and first bookings for
pilots. Keep contact details out of product analytics. Publish
pricing, customer stories and payment claims once they are approved and can be
supported. Keep the Advance concept labeled as a proposal and use fictional
data in public booking examples.

## Current scope

`apps/tymo-web` owns the public site and demo booking. The booking page reads
the host's Google Calendar through the site's own backend, books a Meet call,
and stores the request in private Postgres. The team reviews requests at
`/admin` or through the operator command in [the deployment guide](DEPLOY.md). Booking,
staff workflows and payment testing have their existing app entry points.
