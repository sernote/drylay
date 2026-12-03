# Sampling percentiles preserves request outcomes

Two streams run independently. FAQ requests go to a response cache, and chat requests go to an LLM. Does a change in chat latency alter which FAQ requests hit the cache?

In A the LLM runs at its usual speed. In B it takes three times as long to serve requests from second 200 to second 260. Both runs stop admitting chat requests at second 250 so every admitted chat request has time to finish.

The response cache has no downstream service, so each FAQ cache miss fails. The overall success rate counts both streams. Since the same chat requests complete in both runs, any difference in the success rate would reveal a change in the FAQ hit count.

About 60,000 requests succeed in 300 seconds. The percentile sample holds 40,000 observations. Once it is full, the *n*th observation replaces a randomly chosen entry with probability 40,000/*n*.

With the same seeds, both runs report exactly the same success rate (about 50.115%). The slowdown changes when chat responses finish. The percentile sampler uses its own random number generator, so those completions leave FAQ cache decisions independent of chat timing.

An earlier version shared the sampler's random number generator with the cache, services and router. Once the sample filled up, chat completions could move that generator forward between two FAQ requests. That changed which requests hit the cache.

This synthetic setup makes a cache hit observable as a successful response. The expected difference between A and B is exactly zero, even though success rates vary across seeds.

```sh
node cli.js case run cases/percentiles-keep-outcomes
```
