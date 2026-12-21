# 05 · Evaluation, cost and brand settings

**Outcome** — A reproducible measure of outcomes, business-rule failures and cost.

- [ ] Replay all 300 samples through the real conversation service with a fake transport and injectable IST clock. Feed one customer turn at a time. Keep gold and future text out of the runtime. The 21 empty sequences need a clock advance.
- [ ] Fix the base replay to Monday 21 Dec 2026 in IST. Test weekend and midnight cases separately. Use independent PIN serviceability fixtures. Check all 11 initial PIN rejections and preservation of the other fields.
- [ ] Report action accuracy and full correctness out of 300 by language and action. A correct action with a wrong slot fails full correctness. Identify unsafe writes and abstentions. Distinguish mocked model runs from real inference.
- [ ] Group repeated message arrays when tuning. There are only 130 unique sequences. Hold out new paraphrases, mixed scripts, corrections, repeated confirmations and missing preferences.
- [ ] Track requests, actual tokens, retry costs, channel spend and allocated hosting. Show INR per distinct provisional rescue with the FX date and zero-denominator handling. Separate credit-adjusted and normalized cost. Explain any result above ₹10.
- [ ] Add two brand profiles and a default. Enforce allowed actions before execution. Brand settings cannot weaken policy. Sample dialogs cover five of the ten event brands.

**Exit evidence** — Re-run T1–14 in their appropriate environments. Report the tested commit, replay command, date, mode, counts and untested cases. Never present a successful write as a completed delivery.
