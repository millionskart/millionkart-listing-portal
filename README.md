# Millionkart POD Listing Portal

Internal listing-request portal for Millionkart's Listing Department.

## What it does

- Marketers submit a POD listing request: product photo or link, target website, and a reference listing to match.
- The listing bot picks up new requests, builds the listing in the reference format, and records a Grade A rubric score.
- Reviewers use **Approve (Make Live)** or **Remake (With Changes)** beside each request.
- Remake remarks are kept in the training log so later listings can follow them.

## Phase 1 stores (POD only)

- boldacc.co
- alphacases.in
- prettyplz.in

## Files

- `index.html` — the portal (open it directly, or serve it with GitHub Pages from `main` / root).
- `google-apps-script-backend.gs` — Google Sheet sync backend.

## Google Sheet sync

1. Create a Google Sheet and open **Extensions → Apps Script**.
2. Paste `google-apps-script-backend.gs` and save.
3. **Deploy → New deployment → Web app**. Execute as **Me**, access **Anyone**, then deploy.
4. Copy the Web App URL (ends in `/exec`) into the portal's **Google Sheet Sync & Setup** tab.

The portal works in local preview mode until that URL is added. The URL is stored only in the browser.

## Security

This repository contains no logins, passwords, API keys, tokens, or OTPs. Do not add any.
