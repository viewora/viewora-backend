# DRAFT: Viewora Self-Hosting License Agreement

> **DRAFT FOR LEGAL REVIEW. NOT FOR USE.** Written by the product team to describe what the
> product actually does. It is not legal advice. A Kenyan advocate must review and rewrite it before any
> client sees it, in particular clauses 4 (ownership), 8 (data protection), 10 (liability),
> 12 (termination) and 15 (governing law and disputes). Items in [brackets] are decisions still open.

**Between:** [Viewora legal entity name], [registration number], [address], Kenya ("Viewora")
**and:** the customer named in the Order Form ("the Customer").

This agreement and the Order Form that refers to it together make up the contract. If they
conflict, the Order Form wins for prices, tours, domains and dates; this agreement wins for everything else.

## 1. Definitions

- **Tour**: a virtual tour created in the Customer's Viewora account and named in the Order Form.
- **Export**: the folder of files Viewora provides for a Tour: tour data, media, the Player, the
  License File, settings and documentation.
- **Player**: Viewora's viewer software included in an Export, in the version delivered.
- **License File**: the file `license.json`, digitally signed by Viewora, that records the license.
- **Licensed Domains**: the internet domain names listed in the Order Form, and their subdomains.
- **Update Period**: from the start date until the "updates until" date in the Order Form.
- **Sync Token**: a secret code that lets the Customer's server fetch Exports automatically
  (connected licenses only).

## 2. License grant

2.1 Viewora grants the Customer a **non-exclusive, non-transferable, perpetual** license to host,
copy (for backup and deployment) and publicly display the Exports of the Tours on the Licensed
Domains, and on private networks and devices the Customer controls.

2.2 The license continues after the Update Period ends and after this agreement ends for any reason
other than termination for the Customer's breach under clause 12.2. [Lawyer: confirm the license
also survives Viewora ceasing to trade or insolvency, as the marketing promises.]

2.3 The Customer may not: sell, sublicense or rent the Player separately from the Tours; use the
Player with tours not made on Viewora; remove copyright notices; or reverse engineer the Player
except as the law allows despite this restriction.

2.4 **White-label** (if the Order Form says so): the Customer may display the Tours on the Licensed
Domains without the "Powered by Viewora" mark. On any other domain the mark appears automatically.

## 3. Delivery and updates

3.1 Exports are delivered by download from the Customer's Viewora dashboard or by the sync script.
Viewora does not host the Customer's copy.

3.2 During the Update Period the Customer may download newer Player versions as Viewora releases
them. After it, the Customer keeps the newest Player released before the end of the Update Period,
with all the rights in clause 2. Viewora has no duty to release new versions.

3.3 Changes to a Tour are made on Viewora and reach the Customer's copy only when the Customer
downloads or syncs again.

## 4. Ownership

4.1 Viewora keeps all rights in the Player, the Viewora platform and its trademarks. The license is
not a sale.

4.2 [Lawyer and business to decide, and align with the photography / capture terms: who owns the
photographs, floor plans and tour content — the Customer, or Viewora with a license to the Customer?]

4.3 Third-party open-source parts of the Player are licensed under their own terms, listed in
`player/THIRD-PARTY-NOTICES.txt` in every Export. Nothing here limits those licenses.
[Lawyer: review the GSAP "Standard no-charge" license, which is not a standard open-source license,
for redistribution to clients.]

## 5. Fees

5.1 The Customer pays the fees in the Order Form. License fees are one-time per Tour; update and
support renewals and installation help are charged as stated in the Order Form.

5.2 Amounts are in Kenya Shillings (or US dollars where the Order Form says so) and exclude VAT,
which is added at the applicable rate. [Lawyer/accounts: eTIMS invoicing requirements.]

5.3 Licenses are issued after payment. [Decide: payment terms for invoiced clients.]

## 6. Customer responsibilities

6.1 The Customer is responsible for its own servers, hosting, security, backups and uptime, and for
keeping the Sync Token secret. It must tell Viewora promptly if the token may be exposed.

6.2 The Customer must not change the License File. A changed file stops white-label from applying;
the Tour keeps working.

## 7. Support

[Decide the support scope and hours: email support during the Update Period, response target,
what is excluded (the Customer's servers, third-party hosting).] Installation help is only included
if the Order Form says so.

## 8. Data protection

8.1 Self-hosted Tours do not send visitor data to Viewora. Enquiries from the Tour's contact form go
directly to the Customer's own address or email, as set in the Export's settings file.

8.2 For those enquiries and any analytics the Customer adds, the **Customer is the data controller**
under the Data Protection Act, 2019 and is responsible for the notice, consent, security, retention
and deletion they require.

8.3 Viewora processes the Customer account data and Tour content held on the Viewora platform under
[Viewora's privacy policy / data processing terms].

[Lawyer: confirm the controller/processor split and whether a data processing agreement is needed
for the platform side.]

## 9. Warranties

9.1 Viewora warrants that it has the right to grant this license.

9.2 Viewora will, during the Update Period, use reasonable efforts to fix defects in the Player that
it can reproduce. Otherwise the Exports are provided "as is", to the extent the law allows.

## 10. Liability

[Lawyer: cap (e.g. the fees paid in the 12 months before the claim), exclusion of indirect and
consequential loss, and carve-outs the law requires.]

## 11. Confidentiality

Each party keeps the other's non-public information confidential. The Sync Token is the Customer's
confidential information; Viewora stores only a fingerprint of it.

## 12. Term and termination

12.1 This agreement starts on the Order Form date and continues until ended under this clause.

12.2 Viewora may end the license by written notice if the Customer fails to pay undisputed fees
within [30] days of notice, or materially breaches clause 2.3 and does not fix it within [30] days.

12.3 On termination under 12.2, Viewora stops new downloads and syncs and the Customer must stop
using and delete the Exports within [30] days. [Lawyer: Viewora cannot technically switch off a
delivered copy; enforcement is contractual. Confirm this clause is enforceable as written.]

12.4 Clauses 2.2, 4, 8, 10, 11, 15 and any accrued payment obligations survive.

## 13. Continuity

If Viewora stops trading, the Customer may keep using the Exports it holds under clause 2. Viewora
will [decide: e.g. publish the final Player version and notice, or place it in escrow].

## 14. General

Entire agreement; changes only in writing signed by both; no assignment by the Customer without
consent [except to a successor of its business]; notices by email to the addresses in the Order Form;
severability; no waiver.

## 15. Governing law and disputes

The laws of Kenya govern this agreement. [Lawyer: courts of Nairobi, or arbitration under the
Nairobi Centre for International Arbitration rules; negotiation step first.]
