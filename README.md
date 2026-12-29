# Millions Listing Portal

Simple shared listing-request portal.

## What it does

- Anyone on the team signs in with their name and the shared passcode.
- After sign-in, they can submit a product request with these fields: website, design name, shell/series, at least one brand, and a photo. A similar product link, priority, and notes are optional. Asked by is filled from the signed-in name.
- Models, colours, and price are not entered on the form. The listing team sets them later from the Zopoxo raw SKU for that shell and brand.
- Design names must be unique. The portal rejects a name that matches an existing request or a product title on boldacc.co, alphacases.in, prettyplz.in, millioncases.com, casedekho.com, or peeperly.in.
- Uploaded photos are kept at up to 1600 px on the long side (up to 8 photos per request), so they stay above the 800 x 800 listing minimum. Photos smaller than that are not enlarged.
- Brand chips come from `data/brands-models.json`.
- The live site keeps one shared list for every device.
- If a request, approval, or change note cannot be sent, it stays on that device marked **Not sent yet** and is sent again on its own, also after a reload.
- Reviewers use **Approve & Make Live** or **Send Back With Changes**. The signed-in name is saved as Asked by, Approved by, or Remake by.
- Change notes are kept in **Past Feedback** so the same mistake is not repeated.
- Every sign-in, request, approval, and status change is stored in the **Activity** tab.

## Websites

Request websites:

- boldacc.co
- alphacases.in
- prettyplz.in

Name checks also read public product titles from millioncases.com, casedekho.com, and peeperly.in.

## Files

- `index.html` — the portal.
- `data/brands-models.json` — verified phone brands and models from alphacases.in and boldacc.co. The form uses the brand names.
- `api/portal.js` — shared live API backed by Vercel Blob.
- `lib/name-index.js` — design-name normalisation and store title index.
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
