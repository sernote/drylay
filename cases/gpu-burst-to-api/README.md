# GPU burst to external API

When a single owned GPU (`32` decode slots, `queueMax = 8`) hits a 20-second `3×` traffic spike (`t = 30..50 s`), should the router wait for `queue_full` failover (`standby` + `failover: true`) or spill excess requests to an external API as soon as GPU slots saturate (`least` + `burst: true`)?

Both variants share the exact same traffic stream (`2 rps` baseline + `3×` spike, 120 s window, 5 seeds from seed 7) and assume an unthrottled external API (`$3/$15` per Mtok, `$0.30/Mtok` cached input with 300 s TTL, 4 prefixes, 60% shared prompt) alongside a flat `$5/h` owned GPU. The latency-vs-spend trade-off scales directly with `queueMax`: shorter GPU queues spill earlier with smaller latency gaps, while deeper queues amplify both the TTFT spike on A and the relative savings of early burst on B.

```sh
npx @ser_no/drylay case run gpu-burst-to-api
```
