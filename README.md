# Millions Listing Portal

Simple shared listing-request portal.

## What it does

- Anyone on the team signs in with their name and the shared passcode.
- After sign-in, they can submit a product request with these fields: website, design name, shell/series, at least one brand, and a photo. A similar product link, priority, and notes are optional. Asked by is filled from the signed-in name.
- **Let the portal pick the name** asks the portal for a unique two-word name. The requester can keep the suggestion, ask for another, or leave the name blank so it is assigned on submit. Auto-named requests show an **Auto-named** badge.
- Models, colours, and price are not entered on the form. The listing team sets them later from the Zopoxo raw SKU for that shell and brand.
- Design names must be unique. The portal rejects a name that matches an existing request or a product title on boldacc.co, alphacases.in, prettyplz.in, millioncases.com, casedekho.com, or peeperly.in.
- If a request repeats an existing design, the request card and request detail show a red banner: **Design repeats an existing design**, with the existing design name and links to the matching product pages, plus **Please submit a different design.** Name clashes show **Name already used** the same way. Matches are stored on `duplicateOf` (`name`, `store`, `url`). Older `duplicateCheck.match` text is still read when `duplicateOf` is missing.
- `GET /api/portal?action=suggestName&store=<store>&series=<series>` returns a unique generated name. Optional `exclude` skips names already shown. Store titles are cached in `portal_kv` for about 1 hour. Chosen names are reserved so two requests cannot get the same one.
- Uploaded photos are kept at up to 1600 px on the long side (up to 8 photos per request), so they stay above the 800 x 800 listing minimum. Photos smaller than that are not enlarged.
- Brand chips come from `data/brands-models.json`. When Million Cases is selected, the form shows the phone brands that store sells.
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
- millioncases.com

Name checks also read public product titles from millioncases.com, casedekho.com, and peeperly.in.

## Files

- `index.html` — the portal.
- `data/brands-models.json` — verified phone brands and models from alphacases.in, boldacc.co, and millioncases.com. The form uses the brand names.
- `api/portal.js` — shared live API backed by Neon Postgres.
- `lib/name-index.js` — design-name normalisation and store title index.
- `lib/name-generator.js` — curated two-word names for the portal name picker.
- `lib/duplicate-match.js` — duplicate design and name match parsing, including the older `duplicateCheck.match` string.
- `scripts/check-index.js` — extracts the portal page script so it can be syntax-checked.
- `google-apps-script-backend.gs` — optional older Google Sheet backend, not needed for the live portal.

## Live hosting

The Vercel project stores portal data in the connected Neon Postgres database. These environment variables must stay set on Vercel. Do not put their values in this repository.

- `DATABASE_URL` / `POSTGRES_URL` — shared portal storage
- `PORTAL_PASSCODE` — team sign-in passcode
- `PORTAL_BOT_KEY` — key for TL - Listing bot routines (`x-portal-key` header)

Photos are served from `GET /api/portal?action=image&id=...`. Always read portal data through `api/portal.js`.

If the page is opened as a local `file://` copy, sign-in cannot reach the live API.

## Security

This repository contains no logins, passwords, API keys, tokens, or OTPs. Do not add any.
