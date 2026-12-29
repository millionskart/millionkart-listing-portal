# Millions Listing Portal

Simple shared listing-request portal.

## What it does

- Anyone on the team signs in with their name and the shared passcode.
- After sign-in, they can submit a product request with 4 required items: website, photo, a similar product link, and at least one phone model. Price, series, colours, and notes are optional.
- Uploaded photos are kept at up to 1600 px on the long side (up to 8 photos per request), so they stay above the 800 x 800 listing minimum. Photos smaller than that are not enlarged.
- Phone models use a Brand → Model picker with every brand and model sold on alphacases.in and boldacc.co.
- The live site keeps one shared list for every device.
- If a request, approval, or change note cannot be sent, it stays on that device marked **Not sent yet** and is sent again on its own, also after a reload.
- Reviewers use **Approve & Make Live** or **Send Back With Changes**. The signed-in name is saved as Asked by, Approved by, or Remake by.
- Change notes are kept in **Past Feedback** so the same mistake is not repeated.
- Every sign-in, request, approval, and status change is stored in the **Activity** tab.

## Websites

- boldacc.co
- alphacases.in
- prettyplz.in

## Files

- `index.html` — the portal.
- `data/brands-models.json` — verified phone brands and models from alphacases.in and boldacc.co.
- `api/portal.js` — shared live API backed by Vercel Blob.
- `google-apps-script-backend.gs` — optional older Google Sheet backend, not needed for the live portal.

## Live hosting

The Vercel project uses the Blob store `millionkart-listing-portal-data`. These environment variables must stay set on Vercel. Do not put their values in this repository.

- `BLOB_READ_WRITE_TOKEN` — shared portal storage
- `PORTAL_PASSCODE` — team sign-in passcode
- `PORTAL_BOT_KEY` — key for TL - Listing bot routines (`x-portal-key` header)

The Blob store is public, so the request list, activity log, and sign-in attempts are stored under long secret file names. Always read them through `api/portal.js`, never by file link.

If the page is opened as a local `file://` copy, sign-in cannot reach the live API.

## Security

This repository contains no logins, passwords, API keys, tokens, or OTPs. Do not add any.
