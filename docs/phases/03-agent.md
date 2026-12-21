# 03 · Multilingual conversation and safety

**Outcome** — Five NDR openings lead to the right action or a safe close.

- [ ] Model states as a TypeScript union. Handle unreachable, future delivery, address issue, refusal and COD shortfall. Treat STOP independently of the current state.
- [ ] Use the preferred language if present. For 613 missing preferences in the file, ask briefly and adapt. Test English, Hinglish, Devanagari Hindi and Tamil script.
- [ ] Keep raw addresses local. Collect line/house, landmark, city and PIN. Check serviceability with the sandbox. A failed lookup must not be treated as an invalid PIN. Retain valid fields on corrections.
- [ ] Confirm every delivery change, including prepaid and RTO. Clarify disputed orders once. The TMS sends the payment link. Avoid refund, discount or free-delivery promises. End abuse politely and redirect off-topic questions.
- [ ] Use a masked, schema-validated model call for ambiguous intents if it improves measured results. Check the exact outbound prompt. If safe preprocessing or intent fails, clarify or hand over.
- [ ] Gate every outbound path on suppression. Protect opt-out against duplicates. Verify one acknowledgment at most, then silence.

**Exit evidence** — T3–7, T10–11 and T13. Store synthetic regression cases for a changed date, replaced PIN, code switching and double STOP.
