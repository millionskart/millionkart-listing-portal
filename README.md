# Millionkart Listing Portal

Simple shared listing-request portal for Millionkart.

## What it does

- Anyone can submit a product request with 3 required items: website, photo, and a similar product link. Name, price, series, models, colours, and notes are optional.
- The live site keeps one shared list for every device.
- Reviewers use **Approve & Make Live** or **Send Back With Changes**.
- Change notes are kept in **Past Feedback** so the same mistake is not repeated.

## Websites

- boldacc.co
- alphacases.in
- prettyplz.in

## Files

- `index.html` — the portal.
- `api/portal.js` — shared live API backed by Vercel Blob.
- `google-apps-script-backend.gs` — optional older Google Sheet backend, not needed for the live portal.

## Live hosting

The Vercel project uses the Blob store `millionkart-listing-portal-data`. The environment variable `BLOB_READ_WRITE_TOKEN` must stay set on Vercel. Do not put that token in this repository.

If the page is opened as a local `file://` copy, it falls back to this browser only.

## Security

This repository contains no logins, passwords, API keys, tokens, or OTPs. Do not add any.
