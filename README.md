# Telegram approval backend

This service sends customer bundle enquiries to one authorised Telegram administrator and records the administrator's decisions.

## Important limitations and safeguards

- This backend does not process payments, activate mobile data, or verify a person's identity.
- Describe the service accurately to customers. Do not imply official Starlink/Airtel/Orange affiliation unless authorised.
- Tell customers what contact details are collected and why. Collect only what is needed to respond to the enquiry.
- Never ask customers for OTPs, mobile-money PINs, passwords, or account security codes.
- Keep the Telegram bot token private. Put it only in Render Environment Variables, never in browser JavaScript or GitHub.
- The SQLite database must be on persistent storage. A Render free web service has ephemeral local storage; requests may be lost on restarts. A persistent disk may require a paid plan. Check Render's current pricing before deployment.

## Render environment variables

Set these in the service's Environment page:

- `TELEGRAM_BOT_TOKEN`: token from BotFather (secret)
- `TELEGRAM_WEBHOOK_SECRET`: long random value containing only letters, numbers, underscore, or hyphen
- `ADMIN_CHAT_ID`: leave blank initially; set it after sending `/start` to the bot
- `DATABASE_PATH`: `/var/data/approvals.sqlite` when a persistent disk is mounted

The service registers its Telegram webhook automatically when Render supplies `RENDER_EXTERNAL_URL`.

## First-time Telegram setup

1. Deploy the service with the bot token and webhook secret set.
2. Open the bot in Telegram and send `/start`.
3. The bot replies with your chat ID.
4. Copy that chat ID into Render as `ADMIN_CHAT_ID`, then restart the service.
5. Only that Telegram account can use approval buttons.

## Approval flow

1. Submitting an enquiry creates `pending_first` and sends package, price, operator, phone, and first name to the administrator.
2. First-stage APPROVE changes the request to `awaiting_second_name`; REJECT marks it rejected.
3. The website may then request the second name and submit it for a second review.
4. Second-stage APPROVE marks the request approved. REJECT or one of the four reason buttons records a rejection reason.

The website frontend still needs to be connected to this API using the deployed Render service URL. Do not treat the workflow as live until that integration and end-to-end tests are complete.
