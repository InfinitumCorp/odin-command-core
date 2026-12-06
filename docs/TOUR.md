# ODIN°™ Command Core — automated dashboard tour

Ten stops through the live console, driven by a browser automation script against the
running exercise. Every number below was measured from the running app, not staged.

---

### 01 · Sign-in gate

![Sign-in gate](tour/01-gate.png)

White Infinitum card. Operator ids come in three forms: plain exercise ids (`CDR-1`),
CUMULUS://OPID™ military references, and the master sign-on email
(`william@cumuluscloud.app`, commander). Signing keys are FIDO2 hardware or an
unexportable browser key.

### 02 · Enrolling the master identity

![Enroll form](tour/02-enroll.png)

One-time code (25 Crockford-base32 characters, shown once) binds the operator's key.
No password ever crosses the wire.

### 03 · The full bridge

![Full bridge](tour/03-bridge.png)

Command rail on the left: wordmark, decision-cycle stack, and the live verification
pills — this run read **Ledger verified · 480** and **Signatures valid · 17**.

### 04 · Clock running at 30×

The commander sets the exercise clock (signed command, applies fleet-wide). This run:
**0120Z at 30×** — tracks move, alerts ripen, reports stream.

### 05 · Common operating picture (METATRON¹⁰⁰™)

![Operating picture](tour/05-map.png)

Own assets, unknown/neutral/friendly tracks, ARGUS sensor range, task lines to
objectives, pulsing markers on open decisions. **36 asset/track rows live** on this pass.

### 06 · Observe — incoming reports

![Incoming reports](tour/06-feed.png)

**40 report lines streaming** in real time: CASEVAC requests, resupply confirmations,
comms-degradation notices from external feeds — each timestamped with confidence.

### 07 · Decide — SCALVS.ai™ drafts, the commander approves

![Decision approved](tour/07-decide-after.png)

SCALVS.ai™ drafted course **"Emplace ÆTHER™-1 mesh relay"** (low risk, ETA 120 min).
The commander's Approve click **signed a real intent on the device key** and wrote it to
the ledger — tasks flow to /CNDCTR/™ execution. Analysts can review but never approve.

### 08 · The ledger catches a tamperer

![Tamper caught](tour/08-tamper.png)

*Simulate tamper* edits one past entry in this console's copy. Verification instantly
flips: **"Ledger BROKEN at #241."** Hash chain verification runs in the browser itself.

### 09 · The audit catches a forger

![Forgery caught](tour/09-forge.png)

*Forge approval* re-chains hashes properly so hash verification passes — but the
signature audit still nails it: **"Signature audit FAILED · #483 signed decision
DP-0031 does not match DP-FORGED."** Only registered operator keys with the right role
pass; hardware keys say so explicitly.

### 10 · Closing wide shot

![Final wide shot](tour/10-final.png)

**60 chained ledger entries visible**, every human action signature-checked, every
seal quorum-witnessed by the Firmament replicas.

---

Reproduce locally:

```
start-odin.cmd          # or any server boot of odin-command-core on :5317
node scripts/operator.ts reset WILLIAM@CUMULUSCLOUD.APP   # mint a code
# run the tour script with that code; enrollment is single-use per run
```

Exercise NORTHLANTERN is a simulation. Not for operational use. No weapons release.
