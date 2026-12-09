# An agent on an external API loses prompt caching

**Question.** What happens to the bill and TTFT when a six-step agent on an external API has a dynamic value at the start of its prompt?

**Comparison.** Variant A keeps a stable system prefix across the six-step agent session, paying `priceCacheWrite` on fresh cached blocks and `priceCached` on subsequent steps. Variant B injects `0:bust:Assistant chat`, simulating a per-request value at the start of the prompt that invalidates the provider cache on every step.

**Result.** With a stable prefix, most prompt tokens across the six steps are served from provider cache. Breaking the prefix drops cached prompt tokens below 1 %, multiplies the hourly API bill, and increases TTFT p95 because every step has to prefill the full accumulated context.

**Model limitations.** Uses assumed API token prices, cache TTL, and prefill speed (`basis: assumed`). Provider-side cache eviction under load and variable tool-output distributions are not modeled.

Run: `npx @ser_no/drylay case run agent-api-cache`
