// Tiny server-rendered pages (unsubscribe). Inputs are escaped.
import { escapeHtml } from "./html";

export function page(title: string, bodyHtml: string): string {
  return `<!DOCTYPE html>
<html lang="en-GB">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <title>${escapeHtml(title)} — Shield Pest Control</title>
  <style>
    body { margin: 0; font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; color: #1b1f1d; background: #f4f6f5; }
    main { max-width: 34rem; margin: 0 auto; padding: 3rem 1rem; }
    h1 { color: #1d5c3a; font-size: 1.5rem; }
    button { padding: .8rem 1.4rem; font: inherit; font-weight: 700; color: #fff; background: #1d5c3a; border: 0; border-radius: 8px; cursor: pointer; }
  </style>
</head>
<body><main>${bodyHtml}</main></body>
</html>`;
}

export function unsubConfirmPage(token: string): string {
  return page(
    "Unsubscribe",
    `<h1>Unsubscribe from our emails?</h1>
<p>We'll stop sending follow-up emails about your quote.</p>
<form method="post" action="/unsubscribe?t=${encodeURIComponent(token)}">
  <button type="submit">Yes, unsubscribe me</button>
</form>`,
  );
}

export const unsubDonePage = () =>
  page("Unsubscribed", `<h1>You're unsubscribed</h1><p>We won't email you again about this quote. Sorry for the bother.</p>`);

export const unsubAlreadyPage = () =>
  page("Unsubscribed", `<h1>You're already unsubscribed</h1><p>We won't email you again about this quote.</p>`);

export const unsubErrorPage = () =>
  page(
    "Something went wrong",
    `<h1>Sorry, something went wrong</h1><p>Please try the link again in a minute, or just reply to our email and ask us to stop.</p>`,
  );

export const unsubInvalidPage = () =>
  page(
    "Link not valid",
    `<h1>This link isn't valid</h1><p>It may be incomplete. If you keep getting emails, just reply to one and ask us to stop.</p>`,
  );
