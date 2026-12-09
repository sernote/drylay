# External API vs an owned GPU over a full day

**Question.** When traffic peaks during the day and drops to 15% overnight, is an always-on GPU cheaper than an external API?

**Comparison.** Variant A routes all daily traffic (`profile: day`, `nightPct: 15`) to the external API (with the standby GPU sleeping at zero cost). Variant B switches the router primary to the always-on owned GPU (`billing: own`, `$5/hour` continuously).

**Result.** While the local GPU cuts TTFT p95 by ~70 %, slower per-request decode makes end-to-end p95 ~69 % higher, and overnight idle hours pull average utilization down so the always-on GPU costs ~55 % more over the full day than paying per token on the external API.

**Model limitations.** Uses assumed GPU speed, hourly cost, and API token prices (`basis: assumed`). Compressed 24-hour runs compress each hour to 120 simulated seconds; reserved-instance discounts and autoscaling policies are not modeled.

Run: `npx @ser_no/drylay case run api-vs-gpu-day`
