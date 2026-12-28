# Millionkart Listing Portal

Simple listing-request portal for Millionkart.

## What it does

- Anyone can submit a product request in 5 short steps: website, photo, similar product link, optional name and price, and their name.
- The listing team creates the listing to match the similar product.
- Reviewers use **Approve & Make Live** or **Send Back With Changes**.
- Change notes are kept in **Past Feedback** so the same mistake is not repeated.

## Websites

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
4. Copy the Web App URL (ends in `/exec`) into the portal's **Settings** tab.

The portal works on this computer until that URL is added. The URL is stored only in the browser.

## Security

This repository contains no logins, passwords, API keys, tokens, or OTPs. Do not add any.
