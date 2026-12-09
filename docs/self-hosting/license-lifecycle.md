# License lifecycle

All of this happens in the admin, **Self-hosting** (`/dashboard/self-host`). Every change is
written to the audit log (`self_host.license.*`, `self_host.price.update`, `self_host.export`).

## 1. Issue (after the order is paid)

1. **Find the account** that owns the tours (email or name). Tours stay in the owner's account;
   the license only names which of them may be exported.
2. Tick the tours, set the customer name, type, domains, white-label, *updates until* and where
   enquiries go (their HTTPS address, an email, or off).
3. **Connected** licenses show a sync token **once**. Copy it and send it to the client's developer
   by a private channel. Only its SHA-256 hash and first characters are stored. If it is lost,
   make a new one (the old one stops at once).

The license number (`VO-SH-000001` …) comes from a database sequence and never repeats.

## 2. Change

Edit any field except the owner. Nothing is pushed to the client: the new signed `license.json`
goes out with their next download or sync. Typical changes: add a tour, add a domain, extend
updates after a renewal, switch on white-label after they pay for it.

Switching static → connected creates a token (shown once); connected → static removes it.

## 3. Updates and the perpetual rule

- A license never expires. The client may use the tours, on the licensed domains, for ever.
- `updates_until` limits which **player versions** the license covers: a player built on a later day
  shows the badge instead of applying the license (the tour still works).
- Downloads and syncs always pick the newest player built on or before `updates_until`. So when
  updates end, the client keeps getting the last player they were entitled to, with everything
  their license allows, including white-label.
- Renewal = move `updates_until` forward. Their next sync brings the newest player.

## 4. Revoke (non-payment, broken agreement)

Revoking needs a reason (kept with the license) and:

- stops new downloads from the dashboard and stops the sync token;
- **cannot switch off copies already on their servers.** There is no call home by design: that is
  the promise that makes the product safe for clients. The signed license already delivered keeps
  applying to the player it was delivered with. Enforcement after that is contractual.

Revoking is final in the UI. To restore a client, issue a new license.

## 5. White-label

`white_label: true` removes the "Powered by Viewora" mark (and the car-tour badge) only when the
page's hostname matches a licensed domain. Anywhere else, the tour works and shows the mark.
That is the whole enforcement: a copied tour on another site advertises Viewora.

## 6. When a client sends a file in

Paste it into **Check a license file**. It tells you whether Viewora signed it, what it grants and
which player version it covers. A changed file fails the signature.

## What the client sees when something is wrong

The tour always opens. The badge shows and the browser console explains why:

| Console message starts | Cause | Fix |
|---|---|---|
| `license.json is missing or not a Viewora license` | File not uploaded | Upload the whole folder |
| `this tour is not listed in the license` | Folder from another tour, or tour removed from the license | Add the tour, they download again |
| `the license signature does not match` | File edited, or not ours | Download again |
| `this site (…) is not one of the licensed domains` | New domain | Add the domain, they download again |
| `this player was released on …, after the license's updates ended` | Newer player copied in by hand | Renew updates, or use the export Viewora gave them |
| `license key "k2" is not known to this player version` | Key rotated after this player was built | See runbook: rotating the signing key |
| `could not check the signature here` | Very old browser or WebView | None needed: the tour works with the badge |
